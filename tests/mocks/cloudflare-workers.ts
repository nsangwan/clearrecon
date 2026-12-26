export class DurableObject<E = unknown> {
  protected readonly ctx: DurableObjectState;
  protected readonly env: E;

  constructor(ctx: DurableObjectState, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class RpcTarget {}

export class EmailMessage {
  constructor(public from: string, public to: string, public raw: unknown) {}
}

export const exports = {};
