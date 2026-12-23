/** A rule the request broke. The code is stable and the message is safe to show the user. */
export class CommerceError extends Error {
  constructor(public code: string, message: string) { super(message); }
}
