import { z } from 'zod';
import { Api, by } from '../../http/api';
import { created, ok } from '../../http/respond';
import { flag, hasChange, idParams, NO_CHANGE, optionalText, queryFlag, sacCode, text, uuid } from '../../http/schemas';
import { coursesService, programsService } from './masters.service';

/* Programs and Courses. */
export const mastersApi = new Api('Masters: programs and courses');

const programBody = z.object({
  name: text('Program name', 2, 200),
  code: optionalText('Code', 40).optional(),
  description: optionalText('Description', 1000).optional(),
  is_active: flag('is_active').optional(),
});

const courseFields = {
  program_id: uuid,
  name: text('Course name', 2, 300),
  code: optionalText('Course code', 40).optional(),
  category: optionalText('Category / eligibility', 300).optional(),
  duration_value: z.number().int().positive('Duration must be a positive whole number').max(1000).nullable().optional(),
  duration_unit: z.enum(['DAYS', 'WEEKS', 'MONTHS']).nullable().optional(),
  /* Printed on the course's tax invoices instead of the code in the settings. */
  sac_code: sacCode.nullable().optional(),
  is_active: flag('is_active').optional(),
};

mastersApi.get(
  '/programs',
  {
    auth: 'user',
    can: ['masters.view', 'batches.view', 'financial_config.view'],
    summary: 'Programs, A to Z',
    query: z.object({ search: z.string().trim().max(100).optional(), is_active: queryFlag.optional() }).strict(),
  },
  async (c) => ok(c.res, await programsService.list(c.query)),
);

mastersApi.get(
  '/programs/:id',
  { auth: 'user', can: ['masters.view', 'batches.view'], summary: 'One program', params: idParams, notFound: 'Program not found' },
  async (c) => ok(c.res, await programsService.get(c.params.id)),
);

mastersApi.post(
  '/programs',
  { auth: 'user', can: 'masters.create', summary: 'Adds a program', status: 201, body: programBody.strict() },
  async (c) => created(c.res, await programsService.create(by(c), c.body), 'Program added'),
);

mastersApi.patch(
  '/programs/:id',
  {
    auth: 'user',
    can: 'masters.edit',
    summary: 'Changes a program, switches it on or off',
    params: idParams,
    notFound: 'Program not found',
    body: programBody.partial().strict().refine(hasChange, NO_CHANGE),
  },
  async (c) => ok(c.res, await programsService.update(by(c), c.params.id, c.body), 'Program saved'),
);

mastersApi.delete(
  '/programs/:id',
  { auth: 'user', can: 'masters.delete', summary: 'Deletes a program not in use', params: idParams, notFound: 'Program not found' },
  async (c) => {
    await programsService.remove(by(c), c.params.id);
    ok(c.res, null, 'Program deleted');
  },
);

mastersApi.get(
  '/courses',
  {
    auth: 'user',
    can: ['masters.view', 'batches.view', 'financial_config.view'],
    summary: 'Courses, by program',
    query: z.object({ program_id: uuid.optional(), search: z.string().trim().max(100).optional(), is_active: queryFlag.optional() }).strict(),
  },
  async (c) => ok(c.res, await coursesService.list(c.query)),
);

mastersApi.get(
  '/courses/:id',
  { auth: 'user', can: ['masters.view', 'batches.view', 'financial_config.view'], summary: 'One course', params: idParams, notFound: 'Course not found' },
  async (c) => ok(c.res, await coursesService.get(c.params.id)),
);

mastersApi.post(
  '/courses',
  { auth: 'user', can: 'masters.create', summary: 'Adds a course to a program', status: 201, body: z.object(courseFields).strict() },
  async (c) => created(c.res, await coursesService.create(by(c), c.body), 'Course added'),
);

mastersApi.patch(
  '/courses/:id',
  {
    auth: 'user',
    can: 'masters.edit',
    summary: 'Changes a course, switches it on or off',
    params: idParams,
    notFound: 'Course not found',
    body: z.object(courseFields).partial().strict().refine(hasChange, NO_CHANGE),
  },
  async (c) => ok(c.res, await coursesService.update(by(c), c.params.id, c.body), 'Course saved'),
);

mastersApi.delete(
  '/courses/:id',
  { auth: 'user', can: 'masters.delete', summary: 'Deletes a course not in use', params: idParams, notFound: 'Course not found' },
  async (c) => {
    await coursesService.remove(by(c), c.params.id);
    ok(c.res, null, 'Course deleted');
  },
);
