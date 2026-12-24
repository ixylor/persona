/**
 * Longest time speech may hold the clock without one word from the user: enough for a long
 * monologue that is transcribed only at its end, and an end for constant noise, or for an avatar
 * that goes on talking to an empty room.
 */
const HOLD_BUDGET_MS = 300_000;
/** An avatar that goes on after a pause this short is still giving the same answer. */
const SAME_ANSWER_MS = 10_000;

/**
 * How long nobody has spoken in this call. Only a conversation starts it anew: words of the user,
 * a push-to-talk hold, and the avatar answering them. Any other sound (noise, words the
 * application or the provider has the avatar say on its own) stops the clock while it lasts, so
 * nobody is cut off, but does not set it back.
 */
export class QuietClock {
  /** Counts the starts, so that an answer to an older report is recognised. */
  restarts = 0;
  private quietMs = 0;
  private budgetMs = HOLD_BUDGET_MS;
  private at: number;
  private away = true;
  private held = false;
  private user = false;
  private avatar = false;
  /** The user said something, or the call began: what the avatar says next answers that. */
  private answerDue = true;
  private answering = false;
  private answeredAt?: number;
  constructor(private readonly now: () => number) {
    this.at = now();
  }
  private tick(): void {
    const now = this.now();
    let passed = Math.max(0, now - this.at);
    this.at = now;
    if (this.away || this.held) return;
    if (this.user || this.avatar) {
      const covered = Math.min(passed, this.budgetMs);
      this.budgetMs -= covered;
      passed -= covered;
    }
    this.quietMs += passed;
  }
  /** The conversation goes on now. */
  restart(): void {
    this.tick();
    this.quietMs = 0;
    this.budgetMs = HOLD_BUDGET_MS;
    this.restarts++;
  }
  /** The user said words, or is about to: an answer may follow. */
  userActive(): void {
    this.restart();
    this.answerDue = true;
  }
  /** Nobody can speak while no provider is live. */
  setAway(away: boolean): void {
    this.tick();
    this.away = away;
  }
  setHeld(held: boolean): void {
    this.userActive();
    this.held = held;
  }
  userSpeaking(speaking: boolean): void {
    this.tick();
    this.user = speaking;
  }
  /** `said`: the application had the avatar say this. */
  avatarSpeaking(speaking: boolean, said = false): void {
    this.tick();
    if (speaking) {
      const goesOn =
        this.answeredAt !== undefined && this.now() - this.answeredAt <= SAME_ANSWER_MS;
      this.answering = !said && (this.answerDue || goesOn);
      if (this.answering) {
        this.answerDue = false;
        this.restart();
      }
    } else if (this.answering) {
      this.answering = false;
      this.answeredAt = this.now();
      this.restart();
    }
    this.avatar = speaking;
  }
  /** More words of the avatar arrived: however long the answer is, it is not silence. */
  avatarWords(): void {
    if (this.answering) this.restart();
  }
  /** True while neither the user nor the avatar makes a sound and push to talk is not held. */
  isSilent(): boolean {
    return !this.held && !this.user && !this.avatar;
  }
  /** True while somebody speaks and that holds the clock. */
  isHeld(): boolean {
    this.tick();
    return this.held || ((this.user || this.avatar) && this.budgetMs > 0);
  }
  /** Quiet time so far, in seconds. */
  seconds(): number {
    this.tick();
    return Math.round(this.quietMs) / 1000;
  }
}
