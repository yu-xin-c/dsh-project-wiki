import { BlockAssembler } from '@deepseek-ai/dsh-llm'

/**
 * Minimal assembler surface consumed by the auto-draft pipeline. Kept as its
 * own module so the `@deepseek-ai/dsh-llm` runtime dependency only enters the
 * production bundle (tests inject a fake assembler instead).
 */
export interface AssemblerLike {
  push(chunk: unknown): void
  readonly finish: { kind: string; failure?: { message?: string; code?: string } } | undefined
  blocks(): Array<{ type: string; text?: string }>
}

export function createBlockAssembler(): AssemblerLike {
  return new BlockAssembler() as unknown as AssemblerLike
}
