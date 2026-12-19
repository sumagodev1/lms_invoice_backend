import { describe, expect, it } from 'vitest';
import { recognise } from '../src/modules/integrations/recognise';

/* Reading the fields out of an answer (src/modules/integrations/recognise.ts). All answers here are inventions. */
const nothing = { records_path: '', field_mapping: {}, date_format: 'YYYY-MM-DD' };
const read = (data: unknown, entered = nothing as Parameters<typeof recognise>[1]) => recognise(data, entered);
const mapping = (record: object, ...more: object[]) => {
  const r = read([record, ...more]);
  return 'records' in r ? r.recognised!.field_mapping : r;
};

describe('the list of batches', () => {
  const batch = { id: 1, name: 'A' };
  it('is found wherever it is, the outermost first', () => {
    expect(read([batch])).toMatchObject({ records: [batch], recognised: { records_path: '' } });
    expect(read({ data: { items: [batch], pages: 1 } })).toMatchObject({ recognised: { records_path: 'data.items' } });
    expect(read({ errors: [], result: [batch] })).toMatchObject({ recognised: { records_path: 'result' } });
  });
  it('that was entered comes first', () => {
    expect(read({ other: [{ id: 9 }], mine: [batch] }, { ...nothing, records_path: 'mine' })).toMatchObject({ records: [batch], recognised: { records_path: 'mine' } });
  });
  it('that is empty recognises nothing yet; without any list there is nothing to read', () => {
    expect(read({ success: true, data: [] })).toEqual({ records: [], recognised: null });
    expect(read({ success: true, data: null })).toEqual({ fields: [] });
    expect(read('text')).toEqual({ fields: [] });
  });
});

describe('the fields', () => {
  it('are known in the usual ways of writing them', () => {
    const flat = { batch_id: 'B1', batch_name: 'A', course_code: 'C', total_students: '28', batch_start_date: '2027-01-01', endDate: '2027-03-31', StartedAt: '2027-01-01T04:00:00Z', center_name: 'Pune', programme_name: 'P' };
    expect(mapping(flat)).toEqual({
      external_id: 'batch_id', name: 'batch_name', course_code: 'course_code', approved_quantity: 'total_students', start_date: 'batch_start_date', end_date: 'endDate', started_at: 'StartedAt', centre_name: 'center_name', program_name: 'programme_name',
    });
    expect(mapping({ batch: { id: 1, code: 'X', size: 30 }, course: 'Java' })).toEqual({ external_id: 'batch.id', batch_code: 'batch.code', batch_quantity: 'batch.size', course_name: 'course' });
  });
  it('need values that fit: a list of students is no number, and an id is never twice', () => {
    expect(mapping({ id: 1, students: [{ id: 5 }], start_date: 'soon' })).toEqual({ external_id: 'id' });
    expect(mapping({ id: 7, code: 'A' }, { id: 7, code: 'B' })).toEqual({ external_id: 'code', batch_code: 'code' });
    expect(mapping({ id: 1, code: 'A' }, { id: null, code: 'B' })).toMatchObject({ external_id: 'code' });
  });
  it('that are still empty are known all the same, also when only some records have them', () => {
    expect(mapping({ id: 1, ended_at: null, course: null }, { id: 2, ended_at: null, course: { code: 'C' } })).toEqual({ external_id: 'id', ended_at: 'ended_at', course_code: 'course.code' });
  });
  it('that mean something else are left out, not guessed', () => {
    expect(mapping({ id: 1, strength: 30, enrolled: 20, date: '2027-01-01', status: 'ONGOING', fee: 100 })).toEqual({ external_id: 'id' });
  });
  it('entered by hand stay', () => {
    expect(read([{ id: 1, name: 'A', title: 'B' }], { ...nothing, field_mapping: { name: 'title' } })).toMatchObject({ recognised: { field_mapping: { external_id: 'id', name: 'title' } } });
  });
  it('without one that identifies a batch are named', () => {
    expect(read({ data: [{ label: 'A', total: 3 }] })).toEqual({ fields: ['label', 'total'] });
  });
});

it('the way days are written is taken from the values only when they leave no doubt', () => {
  const format = (...days: string[]) => {
    const r = read(days.map((start_date, id) => ({ id, start_date })), { ...nothing, date_format: 'DD/MM/YYYY' });
    return 'records' in r && r.recognised!.date_format;
  };
  expect(format('2027-01-02', '2027-01-31T00:00:00Z')).toBe('YYYY-MM-DD');
  expect(format('02-01-2027')).toBe('DD-MM-YYYY');
  expect(format('02/01/2027', '31/01/2027')).toBe('DD/MM/YYYY');
  expect(format('02/01/2027', '01/31/2027')).toBe('MM/DD/YYYY');
  expect(format('02/01/2027')).toBe('DD/MM/YYYY');
});
