import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSummaryWorkflow } from '../web/summary.ts';
import { summaryContextTooLarge } from '../server/summary-policy.mjs';

const refA = '[record:meeting#opening]';
const refB = '[record:meeting#supplement]';
const opening = refA + '\n{"text":"처음에는 금요일로 제안함"}';
const supplement = refB + '\n{"text":"최종 일정 월요일을 확인함"}';
const transcript = opening + '\n\n' + supplement;
const overflow = () => Object.assign(Error('limit'), {code:summaryContextTooLarge});
const summary = (markdown: string) => ({markdown,questions:[]});

test('summarizes the full record and supplement once when the model accepts the context', async () => {
  const calls: object[] = [];
  const run = createSummaryWorkflow(async body => {calls.push(body); return summary('# 월요일');});
  assert.equal((await run('meeting',transcript,'')).markdown,'# 월요일');
  assert.deepEqual(calls,[{kind:'meeting',context:transcript}]);
});

test('splits only on context overflow, preserves sources, and resumes successful partials after failure', async () => {
  const seen: string[] = [];
  let fail = true;
  const run = createSummaryWorkflow(async ({context,stage}) => {
    seen.push(context);
    if (context === transcript) throw overflow();
    if (context === opening) {
      assert.equal(stage,'partial');
      return summary('# 금요일 제안 ' + refA);
    }
    if (context === supplement) {
      assert.equal(stage,'partial');
      if (fail) throw Error('network interrupted');
      return summary('# 월요일 결정 ' + refB);
    }
    assert.equal(stage,undefined);
    assert(context.indexOf(refA) < context.indexOf(refB));
    assert.match(context,/금요일 제안/);
    assert.match(context,/월요일 결정/);
    return summary('# 월요일');
  });
  await assert.rejects(run('meeting',transcript,''),/network interrupted/);
  fail = false;
  assert.equal((await run('meeting',transcript,'')).markdown,'# 월요일');
  assert.deepEqual(seen.slice(0,4),[transcript,opening,supplement,supplement]);
  assert.equal(seen.length,5);
});

test('does not fan out when the model or connection fails for another reason', async () => {
  let requests = 0;
  const run = createSummaryWorkflow(async () => {
    requests++;
    throw Error('OpenAI 권한 확인');
  });
  await assert.rejects(run('meeting',transcript,''),/권한 확인/);
  assert.equal(requests,1);
});
