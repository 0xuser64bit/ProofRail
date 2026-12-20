import { z } from 'zod';
import { FILE_KINDS } from '../domain/files.ts';
import { RUN_STATUSES } from '../storage/store.ts';

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export const idSchema = z.string().regex(/^[a-z]+_[a-f0-9]{16,32}$/, 'Invalid identifier');

export const addRepositorySchema = z
  .object({
    path: z
      .string()
      .trim()
      .min(1, 'Repository path is required')
      .max(4096, 'Repository path is too long')
      .refine((value) => !value.includes('\0'), 'Repository path contains invalid characters'),
  })
  .strict();

export const captureBaselineSchema = z
  .object({
    ref: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine((value) => !hasControlCharacters(value), 'Ref contains invalid characters')
      .optional(),
  })
  .strict();

export const createRunSchema = z
  .object({
    repoId: idSchema,
    baselineId: idSchema.optional(),
    candidateRef: z
      .string()
      .trim()
      .min(1, 'Candidate ref is required')
      .max(255, 'Candidate ref is too long')
      .refine((value) => !hasControlCharacters(value), 'Candidate ref contains invalid characters')
      .default('working-tree'),
    verifyCommand: z
      .string()
      .trim()
      .min(1, 'Verification command is required')
      .max(1000, 'Verification command is too long')
      .refine((value) => !value.includes('\0'), 'Verification command contains invalid characters'),
    verifyTimeoutSeconds: z.coerce
      .number()
      .int('Timeout must be a whole number of seconds')
      .min(1, 'Timeout must be at least 1 second')
      .max(600, 'Timeout must be at most 600 seconds')
      .default(120),
  })
  .strict();

export const decisionSchema = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    reviewer: z
      .string()
      .trim()
      .min(1, 'Reviewer name is required')
      .max(100, 'Reviewer name is too long')
      .refine((value) => !hasControlCharacters(value), 'Reviewer name contains invalid characters'),
    note: z
      .string()
      .trim()
      .max(2000, 'Note is too long')
      .refine((value) => !value.includes('\0'), 'Note contains invalid characters')
      .default(''),
  })
  .strict();

export const runListQuerySchema = z.object({
  status: z.enum(RUN_STATUSES).optional(),
  repoId: idSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export const baselineListQuerySchema = z.object({
  repoId: idSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export const baselineFilesQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  kind: z.enum(FILE_KINDS).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
