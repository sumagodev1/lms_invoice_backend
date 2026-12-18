import { z } from 'zod';
import { isIsoDate } from '../lib/dates';

/* Building blocks of the request schemas. Text is trimmed; an empty optional text is null. */
export const uuid = z.string().uuid('Must be a valid id');
export const idParams = z.object({ id: uuid }).strict();

export const text = (label: string, min = 1, max = 200) =>
  z
    .string({ required_error: `${label} is required`, invalid_type_error: `${label} must be text` })
    .trim()
    .min(min, min <= 1 ? `${label} is required` : `${label} must be at least ${min} characters`)
    .max(max, `${label} must be at most ${max} characters`);

export const optionalText = (label: string, max = 1000) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    z.string({ invalid_type_error: `${label} must be text` }).trim().max(max, `${label} must be at most ${max} characters`).nullable(),
  );

/* An accounting code for services (SAC): chapter 99, 4 to 6 digits. */
export const sacCode = z.string().trim().regex(/^99\d{2,4}$/, 'A SAC code is 4 to 6 digits and starts with 99');

export const isoDate = (label: string) =>
  z
    .string({ required_error: `${label} is required`, invalid_type_error: `${label} must be a date` })
    .refine(isIsoDate, `${label} must be a date (YYYY-MM-DD)`);

export const flag = (label: string) => z.boolean({ invalid_type_error: `${label} must be true or false` });

export const positiveInt = (label: string) =>
  z
    .number({ required_error: `${label} is required`, invalid_type_error: `${label} must be a number` })
    .int(`${label} must be a whole number`)
    .positive(`${label} must be a positive whole number`);

/* An amount as text or number, at most 2 decimal places, kept as text ("12500.00"). */
export const amount = (label: string, { min = 0, exclusive = true } = {}) =>
  z
    .union([z.string(), z.number()], { invalid_type_error: `${label} must be an amount` })
    .transform((v) => String(v).trim())
    .refine((v) => /^\d{1,12}(\.\d{1,2})?$/.test(v), `${label} must be an amount with at most 2 decimal places`)
    .refine((v) => (exclusive ? Number(v) > min : Number(v) >= min), `${label} must be ${exclusive ? 'more than' : 'at least'} ${min}`);

export const percent = (label: string, { allowZero = false } = {}) =>
  z
    .union([z.string(), z.number()], { invalid_type_error: `${label} must be a percentage` })
    .transform((v) => String(v).trim())
    .refine((v) => /^\d{1,3}(\.\d{1,2})?$/.test(v), `${label} must be a percentage with at most 2 decimal places`)
    .refine((v) => (allowZero ? Number(v) >= 0 : Number(v) > 0) && Number(v) <= 100, `${label} must be ${allowZero ? '0' : 'more than 0'} to 100`);

export const reason = text('Reason', 3, 1000);

export const paging = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(25),
};

export const queryFlag = z.enum(['true', 'false']).transform((v) => v === 'true');

/* At least one field in a PATCH body. */
export const hasChange = (v: Record<string, unknown>) => Object.values(v).some((x) => x !== undefined);
export const NO_CHANGE = { message: 'Nothing to change' };

/* Indian GSTIN (15 characters) and PAN; an empty text is null. */
const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const blankToNull = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v);
export const gstin = (label: string) =>
  z.preprocess(
    blankToNull,
    z.string({ invalid_type_error: `${label} must be text` }).trim().toUpperCase().regex(GSTIN, `${label} must be a valid 15-character GSTIN`).nullable(),
  );
export const pan = (label: string) =>
  z.preprocess(
    blankToNull,
    z.string({ invalid_type_error: `${label} must be text` }).trim().toUpperCase().regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, `${label} must be a valid 10-character PAN`).nullable(),
  );
