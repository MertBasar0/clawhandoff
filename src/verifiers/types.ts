export interface ArtifactVerifier<TInput = unknown, TResult = unknown> {
  readonly kind: "git" | "claude-design";
  verify(input: TInput): Promise<TResult> | TResult;
}
