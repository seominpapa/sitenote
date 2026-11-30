import { draftContext } from '../src/workflow.ts';
import { summaryContextTooLarge, summaryRequestBytes } from '../server/summary-policy.mjs';

type SummaryKind = 'personal' | 'meeting';
type SummaryStage = 'partial' | undefined;
type SummaryRequest = {kind: SummaryKind; context: string; stage?: SummaryStage};
export type Summary = {markdown: string; questions: string[]};
type Progress = {parts: Map<string, Summary>; oversized: Set<string>};
const contextError = () => Error('구간 요약을 하나로 합치지 못했습니다. 원문과 기존 요약은 그대로 있습니다.');
const sectionBreak = '\n\n';
const sourceHeader = /^\[record:[a-zA-Z0-9_:.~-]{1,150}#[a-zA-Z0-9_:.~-]{1,150}\]$/;

function bisect(context: string): [string, string] {
  const center = Math.floor(context.length / 2);
  const prior = context.lastIndexOf(sectionBreak, center);
  const next = context.indexOf(sectionBreak, center);
  const boundary = [prior,next].filter(i => i > context.length / 4 && i < context.length * 3 / 4)
    .sort((a,b) => Math.abs(a-center) - Math.abs(b-center))[0];
  if (boundary !== undefined) return [context.slice(0,boundary),context.slice(boundary + sectionBreak.length)];
  const split = /[\uD800-\uDBFF]/u.test(context[center-1]) ? center-1 : center;
  const left = context.slice(0,split);
  const right = context.slice(split);
  const preceding = left.slice(left.lastIndexOf(sectionBreak) + (left.includes(sectionBreak) ? sectionBreak.length : 1)).split('\n',1)[0];
  return [left,sourceHeader.test(preceding) ? preceding + '\n' + right : right];
}

function overflow(error: unknown) {
  return error && typeof error === 'object' && 'code' in error && error.code === summaryContextTooLarge;
}

async function trySummary(
  request: (body: SummaryRequest) => Promise<Summary>, body: SummaryRequest, progress: Progress,
): Promise<Summary | undefined> {
  const key = (body.stage ?? 'final') + '\n' + body.context;
  const cached = progress.parts.get(key);
  if (cached) return cached;
  if (progress.oversized.has(key)) return;
  if (new TextEncoder().encode(JSON.stringify(body)).length <= summaryRequestBytes) {
    try {
      const result = await request(body);
      if (body.stage) progress.parts.set(key,result);
      return result;
    } catch (error) {
      if (!overflow(error)) throw error;
    }
  }
  progress.oversized.add(key);
}

async function summarizeContext(
  request: (body: SummaryRequest) => Promise<Summary>, kind: SummaryKind, context: string,
  stage: SummaryStage, progress: Progress, depth = 0,
): Promise<Summary> {
  const direct = await trySummary(request,{kind,context,...(stage && {stage})},progress);
  if (direct) return direct;
  if (depth >= 16 || context.length < 2) throw contextError();
  const drafts: string[] = [];
  for (const part of bisect(context)) {
    if (!part.trim() || part.length >= context.length) throw contextError();
    const draft = await summarizeContext(request,kind,part,'partial',progress,depth+1);
    drafts.push(draftContext(draft.markdown,draft.questions,part));
  }
  const joined = '구간별 요약 자료 (시간 순서):\n\n' + drafts.join(sectionBreak);
  // A merged result may fit even if it is longer than its source (e.g. a small custom model).
  // Only keep subdividing merged text if it actually shrank.
  if (joined.length >= context.length) {
    const merged = await trySummary(request,{kind,context:joined,...(stage && {stage})},progress);
    if (merged) return merged;
    throw contextError();
  }
  return summarizeContext(request,kind,joined,stage,progress,depth+1);
}

export function createSummaryWorkflow(request: (body: SummaryRequest) => Promise<Summary>) {
  // Bound retry data to one unchanged note per window, and forget it after success.
  let retry: {kind: SummaryKind; context: string; progress: Progress} | undefined;
  return async (kind: SummaryKind, transcript: string, related: string): Promise<Summary> => {
    const context = [transcript,related].filter(Boolean).join(sectionBreak);
    const previous = retry?.kind === kind && retry.context === context ? retry : undefined;
    const attempt = previous ?? {kind,context,progress:{parts:new Map(),oversized:new Set()}};
    retry = attempt;
    const result = await summarizeContext(request,kind,context,undefined,attempt.progress);
    if (retry === attempt) retry = undefined;
    return result;
  };
}
