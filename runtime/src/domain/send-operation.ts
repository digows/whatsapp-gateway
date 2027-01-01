import {
  type AccountScope,
  AccountScopeSchema,
  type OperationResult,
  type OperationState,
} from "@digows/whatsapp-gateway-contracts";

export class SendOperation implements OperationResult
{
  private currentState: OperationState = "PENDING";
  get state(): OperationState
  {
    return this.currentState;
  }
  private acceptedCount = 0;
  get acceptedParts(): number
  {
    return this.acceptedCount;
  }
  get workspaceId(): string
  {
    return this.scope.workspaceId;
  }
  get accountId(): string
  {
    return this.scope.accountId;
  }
  private readonly scope: AccountScope;
  constructor(
    readonly key: string,
    readonly digest: string,
    readonly nativeIds: readonly string[],
    scope: AccountScope,
  )
  {
    this.scope = Object.freeze(
      AccountScopeSchema.parse({ workspaceId: scope.workspaceId, accountId: scope.accountId }),
    );
  }
  static restore(result: OperationResult): SendOperation
  {
    const operation = new SendOperation(result.key, result.digest, result.nativeIds, result);
    operation.currentState = result.state;
    operation.acceptedCount = result.acceptedParts;
    return operation;
  }
  is(state: OperationState): boolean
  {
    return this.state === state;
  }
  snapshot(): OperationResult
  {
    return Object.freeze({
      workspaceId: this.workspaceId,
      accountId: this.accountId,
      key: this.key,
      digest: this.digest,
      nativeIds: Object.freeze([...this.nativeIds]),
      acceptedParts: this.acceptedParts,
      state: this.state,
    });
  }
  dispatch(part: number): void
  {
    if (this.state !== "PENDING" || part !== this.acceptedParts || !this.nativeIds[part])
    {
      throw new Error(`Cannot dispatch operation in ${this.state}`);
    }
    this.currentState = "IN_FLIGHT";
  }
  accept(part: number): void
  {
    if (this.state !== "IN_FLIGHT" || part !== this.acceptedParts)
    {
      throw new Error(`Cannot accept operation in ${this.state}`);
    }
    this.acceptedCount++;
    this.currentState = this.acceptedParts === this.nativeIds.length ? "ACCEPTED" : "PENDING";
  }
  failPreparation(): void
  {
    if (this.state !== "PENDING") throw new Error(`Cannot fail preparation in ${this.state}`);
    this.currentState = "FAILED";
  }
  /** Ends a dispatched operation whose current part is sure not to have left. */
  notSent(): void
  {
    if (this.state !== "IN_FLIGHT") throw new Error(`Cannot end operation as not sent in ${this.state}`);
    this.currentState = "FAILED";
  }
  /** Gives back a dispatched operation that the account's stop interrupted, whose current part is sure not to have left. */
  interrupted(): void
  {
    if (this.state !== "IN_FLIGHT") throw new Error(`Cannot interrupt operation in ${this.state}`);
    this.currentState = "PENDING";
  }
  unknown(): void
  {
    if (this.state !== "IN_FLIGHT") throw new Error("Only a dispatched operation can become UNKNOWN");
    this.currentState = "UNKNOWN";
  }
}
