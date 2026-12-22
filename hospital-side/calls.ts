// FOR READING ONLY: this file belongs to the hospital system, which is not in this repository, so
// it does not run here. It shows how a real alert rings a phone and moves to the next person.
// Phone calls to the person an alert went to. An extra to the Alerts screen,
// never a replacement. If the person cannot come or does not answer, the next person in the
// ruleset is alerted at once instead of when their timer runs out.
import { writeAudit } from '../audit.ts';
import type { VoiceCall } from '../generated/prisma/client.ts';
import type { Deps } from '../http/context.ts';
import type { EscalationNotice, Notifier } from '../notifier.ts';
import { WHAT } from '../sms.ts';
import type { CallContext, SpokenAnswer } from '../src/voice/brain.ts';
import type { Caller } from '../src/voice/twilio.ts';

/** The alert kinds that ring a phone. */
const CALLED: readonly string[] = [
  'RED_ARRIVAL_ALERT',
  'RED_NURSE_ASSESSMENT',
  'RED_DOCTOR_REVIEW_OPD',
  'RED_DOCTOR_REVIEW_EMERGENCY',
];

/** Ringing plus the longest call, with room to spare. After this, a missing "ended" is ignored. */
const OPEN_MS = 5 * 60_000;

const FINISHED = [
  'CLOSED',
  'LEFT_WITHOUT_BEING_SEEN',
  'ADMISSION_REQUESTED',
  'ADMITTED',
  'DECLINED',
];

/** What the Alerts screen shows about the call. */
export function phoneStatus(c: VoiceCall, now: Date) {
  const lost = c.placedAt !== null && c.placedAt.getTime() < now.getTime() - OPEN_MS;
  const status =
    c.answer ?? (c.endedAt || lost ? 'NOT_CALLED' : c.placedAt ? 'CALLING' : 'WAITING');
  return { status, etaMinutes: c.etaMinutes };
}

export class VoiceCalls implements Notifier {
  readonly #deps: Deps;
  readonly #caller: Caller;
  readonly #pending = new Set<Promise<void>>();

  constructor(deps: Deps, caller: Caller) {
    this.#deps = deps;
    this.#caller = caller;
  }

  /** Returns at once: a slow phone network must never hold up a counter or the timers. */
  async escalation(n: EscalationNotice): Promise<void> {
    if (n.staffId === null || !CALLED.includes(n.kind)) return;
    this.#background(this.#queue(n.escalationId, n.staffId));
  }

  /** Place calls that were still waiting when the server stopped. */
  async resume(): Promise<void> {
    const waiting = await this.#deps.db.voiceCall.findMany({
      where: { placedAt: null, endedAt: null },
      distinct: ['staffId'],
      select: { staffId: true },
    });
    for (const w of waiting) this.#background(this.callNextInLine(w.staffId));
  }

  /** Wait for calls already being placed (shutdown and tests). */
  async settled(): Promise<void> {
    await Promise.all(this.#pending);
  }

  #background(work: Promise<void>): void {
    const job = work.catch((e: Error) => console.error(`[voice] failed: ${e.name}`));
    this.#pending.add(job);
    void job.finally(() => this.#pending.delete(job));
  }

  async #queue(escalationId: string, staffId: string): Promise<void> {
    await this.#deps.db.voiceCall.createMany({
      data: [{ escalationId, staffId, createdAt: this.#deps.clock.now() }],
      skipDuplicates: true,
    });
    await this.callNextInLine(staffId);
  }

  /** One call at a time per person: the next waiting one is placed when the last has ended. */
  async callNextInLine(staffId: string): Promise<void> {
    const { db, clock } = this.#deps;
    for (;;) {
      const now = clock.now();
      const call = await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${staffId}))`;
        const busy = await tx.voiceCall.count({
          where: {
            staffId,
            endedAt: null,
            placedAt: { gte: new Date(now.getTime() - OPEN_MS) },
          },
        });
        if (busy > 0) return null;
        const next = await tx.voiceCall.findFirst({
          where: { staffId, placedAt: null, endedAt: null },
          orderBy: { createdAt: 'asc' },
        });
        return next && tx.voiceCall.update({ where: { id: next.id }, data: { placedAt: now } });
      });
      if (!call) return;
      const code = await this.#place(call);
      if (code === null) return;
      await db.voiceCall.updateMany({
        where: { id: call.id, endedAt: null },
        data: { endedAt: now },
      });
      await this.#audit(call, 'voice.not_called', { code });
    }
  }

  /** Null when Twilio took the call, otherwise why there is none. */
  async #place(call: VoiceCall): Promise<string | null> {
    const { db, config } = this.#deps;
    if (await this.#dealtWith(call.escalationId)) return 'ALREADY_SEEN';
    const staff = await db.staff.findUnique({
      where: { id: call.staffId },
      select: { mobile: true, active: true },
    });
    if (!staff?.active || !staff.mobile) return 'NO_MOBILE_NUMBER';
    if (!config.VOICE_ALLOWED_NUMBERS.includes(staff.mobile)) return 'NUMBER_NOT_ALLOWED';
    const result = await this.#caller.place(staff.mobile, call.id);
    if (!result.ok) return result.code;
    await this.#audit(call, 'voice.placed', { sid: result.sid });
    return null;
  }

  async #dealtWith(escalationId: string): Promise<boolean> {
    const e = await this.#deps.db.escalation.findUnique({ where: { id: escalationId } });
    if (e?.subjectType !== 'Visit') return false;
    const v = await this.#deps.db.visit.findUnique({
      where: { id: e.subjectId },
      select: { state: true, firstDoctorReviewAt: true },
    });
    return v !== null && (v.firstDoctorReviewAt !== null || FINISHED.includes(v.state));
  }

  /** What to say on this call, or null if there is no such call. Never the patient's name. */
  async context(callId: string): Promise<CallContext | null> {
    const { db } = this.#deps;
    const call = await db.voiceCall.findUnique({ where: { id: callId } }).catch(() => null);
    const e = call && (await db.escalation.findUnique({ where: { id: call.escalationId } }));
    if (!e) return null;
    const visit = await db.visit.findUnique({
      where: { id: e.subjectId },
      select: { tokenNumber: true },
    });
    const dept = await db.department.findUnique({
      where: { id: e.departmentId },
      select: { name: true },
    });
    return {
      what: WHAT[e.kind] ?? 'New alert',
      token: visit?.tokenNumber ?? null,
      department: dept?.name ?? 'Hospital',
      practice: false,
    };
  }

  /**
   * Save what the person said. An answer may still arrive just after they hung up, so it
   * replaces "no answer". True when the next person was alerted because of it.
   */
  async answered(callId: string, a: SpokenAnswer): Promise<boolean> {
    const { db, clock } = this.#deps;
    const { count } = await db.voiceCall.updateMany({
      where: { id: callId, OR: [{ answer: null }, { answer: 'NO_ANSWER' }] },
      data: { answer: a.answer, etaMinutes: a.minutes, answeredAt: clock.now() },
    });
    if (count === 0) return false;
    const call = await db.voiceCall.findUniqueOrThrow({ where: { id: callId } });
    await this.#audit(call, 'voice.answered', { answer: a.answer, etaMinutes: a.minutes });
    return a.answer !== 'COMING' && this.#passOn(call);
  }

  /** Twilio says the call is over. "failed" and "canceled" mean the phone never rang. */
  async ended(callId: string, status: string): Promise<void> {
    const { db, clock } = this.#deps;
    const { count } = await db.voiceCall.updateMany({
      where: { id: callId, endedAt: null },
      data: { endedAt: clock.now() },
    });
    if (count === 0) return;
    const call = await db.voiceCall.findUniqueOrThrow({ where: { id: callId } });
    if (status === 'failed' || status === 'canceled') {
      await this.#audit(call, 'voice.not_called', { code: `CALL_${status.toUpperCase()}` });
    } else if (call.answer === null) {
      await this.answered(callId, { answer: 'NO_ANSWER', minutes: null });
    }
    await this.callNextInLine(call.staffId);
  }

  async #passOn(call: VoiceCall): Promise<boolean> {
    return this.#deps.escalations.passOn(call.escalationId, this.#deps.clock.now());
  }

  /** Who was called about what, never the phone number or the words spoken. */
  async #audit(call: VoiceCall, action: string, after: object): Promise<void> {
    await writeAudit(this.#deps.db, {
      actorStaffId: null,
      actorRole: 'SYSTEM',
      deviceId: null,
      action,
      entityType: 'Escalation',
      entityId: call.escalationId,
      after: { staffId: call.staffId, ...after },
      at: this.#deps.clock.now(),
    });
  }
}
