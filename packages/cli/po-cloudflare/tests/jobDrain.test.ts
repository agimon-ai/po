import { expect, it } from 'vitest';

import { drainJobReferences } from '../src/composition/jobDrain';
import { fileFixture } from './support/fileFixture';

it('fences the precise scope and refuses completion without trusted disposal', () => {
  const { storage } = fileFixture();
  const { sql } = storage;
  drainJobReferences(storage, 'org', 'other');
  sql.exec("INSERT INTO org_job_refs(job_id,workspace,session) VALUES ('a','w','s'),('b','w','t'),('c','x','s')");
  expect(() => drainJobReferences(storage, 'org', 'w', 's')).toThrow('pending');
  expect(sql.exec('SELECT job_id FROM org_job_refs WHERE cancel_requested=1').toArray()).toEqual([{ job_id: 'a' }]);
  sql.exec("UPDATE org_job_refs SET verified_disposal='receipt' WHERE job_id='a'");
  drainJobReferences(storage, 'org', 'w', 's');
  expect(() => drainJobReferences(storage, 'org', 'w')).toThrow('pending');
  expect(sql.exec('SELECT job_id FROM org_job_refs WHERE cancel_requested=1').toArray()).toEqual([{ job_id: 'b' }]);
  expect(() => drainJobReferences(storage, 'org')).toThrow('pending');
  sql.exec("UPDATE org_job_refs SET verified_disposal='settled'");
  drainJobReferences(storage, 'org');
  expect(sql.exec('SELECT job_id FROM org_job_refs').toArray()).toEqual([]);
});
