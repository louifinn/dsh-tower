// Compile-time contracts for the TypeBox-driven tool define path (#45, #277).
import { Type } from '@sinclair/typebox'
import type { DefineTool } from '../types/index.js'

declare const define: DefineTool
declare const ctx: any
const Input = Type.Object({
  label: Type.String(),
  mode: Type.Unsafe<'a' | 'b'>({ type: 'string', enum: ['a', 'b'] }),
  limit: Type.Optional(Type.Integer()),
})

define(ctx, {
  name: 'fixture',
  description: 'fixture',
  parameters: Input,
  async execute(args) {
    const label: string = args.label
    const mode: 'a' | 'b' = args.mode
    // @ts-expect-error required key omitted from the TypeBox schema
    void args.missing
    // @ts-expect-error value outside the schema enum
    const bad: 'a' | 'b' = 'c'
    // @ts-expect-error key not declared by the schema (additionalProperties)
    void args.extra
    // @ts-expect-error #277: the removed explicit repoRoot is not injected into handlers
    void args.repoRoot
    return { label, mode, bad }
  },
})
