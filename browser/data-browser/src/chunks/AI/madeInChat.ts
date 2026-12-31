// @wc-ignore-file

/**
 * What one conversation made and may take away again without asking. Kept as
 * long as the page is: after a reload the assistant asks.
 */
export class MadeInChat {
  private subjects = new Set<string>();
  /** The person said no to these since their last message. */
  private refused = new Set<string>();

  public add(...subjects: string[]): void {
    for (const each of subjects) this.subjects.add(each);
  }

  public has(subject: string): boolean {
    return this.subjects.has(subject);
  }

  public refuse(subjects: string[]): void {
    for (const each of subjects) this.refused.add(each);
  }

  public wasRefused(subject: string): boolean {
    return this.refused.has(subject);
  }

  /** The person said something: what they refused may be what they ask now. */
  public newMessage(): void {
    this.refused.clear();
  }
}
