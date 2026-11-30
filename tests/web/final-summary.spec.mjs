import { expect, test } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../server/app.mjs';
import { transcriptMarkdown } from '../../src/records/markdown.ts';
import { createRecord } from '../../src/records/model.ts';

const original = '점검은 목요일로 제안했습니다.';
const supplemental = '점검을 금요일 오전 아홉 시로 확정했습니다.';
const heading = '완료된 회의 요약';
const startButton = page => page.getByRole('button', {name:'회의 시작',exact:true});
const finishButton = page => page.getByRole('button', {name:'녹음 종료',exact:true});
const followupInvitation = page => page.getByRole('region', {name:'AI 보충 질문을 시작할까요?'});
const typedPanel = page => page.getByRole('region', {name:'글로 보충하기'});

const completion = markdown => Response.json({status:'completed',output:[{type:'message',content:[
  {type:'output_text',text:JSON.stringify({markdown,questions:[]})},
]}]});

async function withMeetingApp(page, check, transport) {
  const summaries = [];
  const starts = [];
  const server = createApp({
    accessToken:randomBytes(32).toString('hex'), openaiKey:'test-openai', sonioxKey:'test-soniox',
    webRoot:process.env.SITENOTE_WEB_TEST_ROOT || fileURLToPath(new URL('../../dist/web',import.meta.url)),
    async transport(url, request) {
      const payload = JSON.parse(request.body);
      if (new URL(url).pathname.endsWith('/input_tokens')) {
        return transport?.(url,payload) ?? Response.json({input_tokens:40});
      }
      const {input, text} = payload;
      expect(text?.format?.name).toBe('record_summary');
      summaries.push(JSON.parse(input));
      return transport?.(url,payload) ?? completion('# ' + heading);
    },
  });
  try {
    const listening = once(server,'listening');
    server.listen(0,'127.0.0.1');
    await listening;
    // Use protocol fixtures to test app navigation and persistence without a microphone service.
    await page.routeWebSocket('**/stream', socket => {
      let mode;
      const emit = value => socket.send(JSON.stringify(value));
      socket.onMessage(raw => {
        const event = JSON.parse(raw);
        if (event.type === 'start') {
          ({mode} = event);
          starts.push(event);
          if (mode === 'consent') {
            emit({type:'error',message:'음성 동의 테스트 생략'});
            return;
          }
          emit({type:'ready',scope:'meeting'});
          if (mode === 'followup') emit({type:'ready',scope:'live'});
          const text = mode === 'meeting' ? original : supplemental;
          if (event.transcriptionModel === 'gpt-live-transcribe') {
            emit({type:'transcription',streamId:mode,sequence:1,offsetMs:event.timeMs,startMs:20,text,final:true,question:false});
          } else {
            emit({type:'soniox',streamId:mode,offsetMs:event.timeMs,tokens:[
              {text,speaker:'1',start_ms:20,end_ms:50,is_final:true}, {text:'<end>',is_final:true},
            ]});
          }
        } else if (event.type === 'finish') {
          emit({type:'finished',flushed:true});
        }
      });
    });
    await page.goto('http://127.0.0.1:' + server.address().port);
    await expect(page.getByText('로컬 서버 연결됨',{exact:true})).toBeVisible();
    await check({summaries,starts});
  } finally {
    await page.close();
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
  }
}

async function stopAtInvitation(page, title) {
  await page.getByLabel('회의 제목',{exact:true}).fill(title);
  await startButton(page).click();
  await expect(page.getByTestId('transcript-turn')).toContainText(original);
  await finishButton(page).click();
  await expect(followupInvitation(page)).toBeVisible();
}

async function expectFinalSummary(page, summaries, {includesSupplement = true} = {}) {
  await expect(page.getByRole('heading',{name:heading,exact:true})).toBeVisible();
  expect(summaries).toHaveLength(1);
  const {source} = summaries[0];
  expect(source).toContain(original);
  if (includesSupplement) expect(source).toContain(supplemental);
  else expect(source).not.toContain(supplemental);
}

test('keeps the meeting title, project and audio option across a settings change', async ({page}) => {
  await withMeetingApp(page, async ({starts}) => {
    const title = page.getByLabel('회의 제목',{exact:true});
    const project = page.getByLabel('회의 프로젝트',{exact:true});
    const audio = page.getByRole('checkbox',{name:'원본 음성 보관'});
    await title.fill('장비 점검 회의');
    await project.fill('북쪽 현장');
    await audio.check();
    await page.getByRole('button',{name:'설정',exact:true}).click();
    await page.getByRole('combobox',{name:'회의 녹음 전사 모델'}).selectOption('soniox');
    await page.getByRole('button',{name:'노트',exact:true}).click();
    await expect(title).toHaveValue('장비 점검 회의');
    await expect(project).toHaveValue('북쪽 현장');
    await expect(audio).toBeChecked();
    await expect(startButton(page)).toBeEnabled();
    await startButton(page).click();
    await expect(page.getByTestId('transcript-turn')).toContainText(original);
    await expect(page.getByTestId('voice-meter')).toContainText('녹음 중');
    expect(starts[0]).toMatchObject({mode:'meeting',transcriptionModel:'soniox'});
    await finishButton(page).click();
    await expect(followupInvitation(page)).toBeVisible();
    await expect(page.getByText(/북쪽 현장/).first()).toBeVisible();
    await page.getByRole('button',{name:'노트',exact:true}).click();
    await expect(title).toHaveValue('');
    await expect(project).toHaveValue('');
    await expect(audio).not.toBeChecked();
  });
});

test('summarizes only after the invitation is dismissed', async ({page}) => {
  await withMeetingApp(page, async ({summaries}) => {
    await stopAtInvitation(page,'보충 질문 생략 회의');
    await expect(page.getByRole('heading',{name:heading,exact:true})).toHaveCount(0);
    expect(summaries).toHaveLength(0);
    await followupInvitation(page).getByRole('button',{name:'이대로 마치기'}).click();
    await expectFinalSummary(page,summaries,{includesSupplement:false});
  });
});

test('leaving the invitation for recent notes still saves the meeting summary', async ({page}) => {
  await withMeetingApp(page, async ({summaries}) => {
    const title = '보충 안내에서 나간 회의';
    await stopAtInvitation(page,title);
    expect(summaries).toHaveLength(0);
    await page.getByRole('button',{name:'노트',exact:true}).click();
    await page.getByTestId('record-item').filter({hasText:title}).click();
    await expectFinalSummary(page,summaries,{includesSupplement:false});
  });
});

test('voice follow-up is saved and included in the only final summary', async ({page}) => {
  await withMeetingApp(page, async ({summaries}) => {
    await stopAtInvitation(page,'음성 보충 회의');
    await followupInvitation(page).getByRole('button',{name:'보충 질문 시작'}).click();
    await expect(page.getByTestId('transcript-turn').filter({hasText:supplemental})).toBeVisible();
    expect(summaries).toHaveLength(0);
    await finishButton(page).click();
    await expectFinalSummary(page,summaries);
    expect(summaries[0].source).toContain('"section":"followup"');
  });
});

test('typed AI follow-up completion summarizes saved answers without another click', async ({page}) => {
  await withMeetingApp(page, async ({summaries}) => {
    await page.route('**/followup', route => route.fulfill({json:route.request().postDataJSON().action === 'question'
      ? {question:'점검일은 최종적으로 언제인가요?'} : {verdict:'complete'}}));
    await stopAtInvitation(page,'글 보충 회의');
    await followupInvitation(page).getByRole('button',{name:'글로 보충하기'}).click();
    await typedPanel(page).getByRole('button',{name:'AI 질문 받기'}).click();
    await expect(typedPanel(page)).toContainText('점검일은 최종적으로 언제인가요?');
    expect(summaries).toHaveLength(0);
    await typedPanel(page).getByLabel('AI 질문에 대한 답변').fill(supplemental);
    await typedPanel(page).getByRole('button',{name:'답변 저장'}).click();
    await expect(typedPanel(page)).toContainText('AI 보충 질문을 마쳤습니다.');
    await expectFinalSummary(page,summaries);
    await typedPanel(page).getByRole('button',{name:'글 보충 닫기'}).click();
    await expect(typedPanel(page)).toHaveCount(0);
    expect(summaries).toHaveLength(1);
  });
});

test('manually entered follow-up waits for the panel to close before summarizing', async ({page}) => {
  await withMeetingApp(page, async ({summaries}) => {
    await stopAtInvitation(page,'직접 작성한 보충 회의');
    await followupInvitation(page).getByRole('button',{name:'글로 보충하기'}).click();
    await typedPanel(page).getByRole('button',{name:'직접 질문과 답변 기록'}).click();
    await typedPanel(page).getByLabel('직접 입력할 질문').fill('점검일은 최종적으로 언제인가요?');
    await typedPanel(page).getByLabel('직접 입력할 답변').fill(supplemental);
    await typedPanel(page).getByRole('button',{name:'질문과 답변 저장'}).click();
    await expect(typedPanel(page)).toContainText('직접 입력한 질문과 답변을 저장했습니다.');
    expect(summaries).toHaveLength(0);
    await typedPanel(page).getByRole('button',{name:'글 보충 닫기'}).click();
    await expectFinalSummary(page,summaries);
  });
});

test('leaving a typed follow-up for settings summarizes the saved question and answer', async ({page}) => {
  await withMeetingApp(page, async ({summaries}) => {
    const title = '직접 보충을 끝내고 설정으로 간 회의';
    await stopAtInvitation(page,title);
    await followupInvitation(page).getByRole('button',{name:'글로 보충하기'}).click();
    await typedPanel(page).getByRole('button',{name:'직접 질문과 답변 기록'}).click();
    await typedPanel(page).getByLabel('직접 입력할 질문').fill('점검일은 최종적으로 언제인가요?');
    await typedPanel(page).getByLabel('직접 입력할 답변').fill(supplemental);
    await typedPanel(page).getByRole('button',{name:'질문과 답변 저장'}).click();
    await expect(typedPanel(page)).toContainText('직접 입력한 질문과 답변을 저장했습니다.');
    expect(summaries).toHaveLength(0);
    await page.getByRole('button',{name:'설정',exact:true}).click();
    await expect(page.getByRole('combobox',{name:'회의 녹음 전사 모델'})).toBeVisible();
    await page.getByRole('button',{name:'노트',exact:true}).click();
    await page.getByTestId('record-item').filter({hasText:title}).click();
    await expectFinalSummary(page,summaries);
    expect(summaries[0].source).toContain('점검일은 최종적으로 언제인가요?');
  });
});

async function storeSavedMeeting(page, record) {
  await page.evaluate(({id,transcript}) => new Promise((resolve,reject) => {
    const open = indexedDB.open('sitenote',1);
    open.onupgradeneeded = () => open.result.createObjectStore('markdown',{keyPath:'id'});
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('markdown','readwrite');
      tx.objectStore('markdown').put({id,'transcript.md':transcript});
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }), {id:record.id,transcript:transcriptMarkdown(record)});
  await page.reload();
}

test('resummarizes a prior long meeting from saved beginning, end and follow-up in one request without recording', async ({page}) => {
  await withMeetingApp(page, async ({summaries,starts}) => {
    const record = createRecord({id:'previous-long-meeting',kind:'meeting',title:'기존 장비 점검 회의',now:'2026-11-29T01:00:00.000Z'});
    const turns = Array.from({length:287}, (_,index) => ({
      id:`long-meeting-original-utterance-${index}`, section:'meeting',role:'speaker',
      speakerId:`meeting:stored:0${index % 3 + 1}`, timeMs:index * 1_000,
      text:index === 0 ? original : index === 286 ? '마지막 안건까지 원문에 남아 있습니다.'
        : `진행 안건 ${index}: 장비 점검 결과와 다음 작업 시 확인할 사항을 논의했습니다. 점검표도 공유합니다.`,
    }));
    turns.push({id:'stored-supplement',section:'followup',role:'speaker',timeMs:288_000,text:supplemental});
    await storeSavedMeeting(page,{...record,turns});
    const note = page.getByTestId('record-item').filter({hasText:record.title});
    await note.click();
    await page.getByRole('button',{name:'요약 만들기',exact:true}).click();
    await expectFinalSummary(page,summaries);
    expect(summaries[0].source.length).toBeGreaterThan(45_000);
    expect(summaries[0].source).toContain('마지막 안건까지 원문에 남아 있습니다.');
    expect(summaries[0].source.match(/^\[record:previous-long-meeting#[^\]]+\]$/gm)).toHaveLength(turns.length);
    expect(starts).toEqual([]);
    await page.reload();
    await note.click();
    await expect(page.getByRole('heading',{name:heading,exact:true})).toBeVisible();
  });
});

test('splits a long meeting, preserves the earlier decision and the later change, and opens both originals', async ({page}) => {
  const record = createRecord({id:'schedule-change',kind:'meeting',title:'자재 납품과 공정 조정 회의',now:'2026-11-29T01:00:00.000Z'});
  const first = '철근 12톤을 금요일 오전 9시에 받기로 결정했습니다. 이민수 담당이 배차를 확인합니다.';
  const last = '진입로 정비로 철근 12톤은 월요일 오전 10시로 변경 확정합니다. 이민수 담당이 목요일까지 운송사에 알립니다.';
  const firstSummary = '초반 결정: 철근 12톤 금요일 오전 9시 납품';
  const lastSummary = '최종 변경: 월요일 오전 10시 납품. 이민수 담당이 목요일까지 운송사에 알림';
  const lastIndex = 599;
  const firstRef = `[record:${record.id}#turn-0]`;
  const lastRef = `[record:${record.id}#turn-${lastIndex}]`;
  const marker = /^\[record:schedule-change#turn-\d+\]$/gm;
  const turns = Array.from({length:lastIndex + 1},(_,index) => ({id:`turn-${index}`,section:'meeting',role:'speaker',
    speakerId:`meeting:stored:${index % 3 + 1}`,timeMs:index * 18_000,
    text:index === 0 ? first : index === lastIndex ? last
      : `안건 ${index}: ${['자재 반입 통로를 확인하고 안전표지 설치 상태를 공유했습니다.',
        '현장 출입차량 대기 장소를 조정하고 배차표를 점검했습니다.',
        '창고 재고표와 운송 기사 연락망이 최신인지 확인했습니다.'][index % 3]}`,
  }));
  const chunks = [];
  let fullTokenCounts = 0;
  let fullGenerations = 0;
  let merged;
  await withMeetingApp(page,async ({starts}) => {
    await storeSavedMeeting(page,{...record,turns});
    await page.getByTestId('record-item').filter({hasText:record.title}).click();
    await page.getByRole('button',{name:'요약 만들기',exact:true}).click();
    const summary = page.locator('#summary');
    await expect(summary).toContainText(firstSummary);
    await expect(summary).toContainText(lastSummary);
    await expect(summary).not.toContainText('[record:');
    expect(fullTokenCounts).toBe(1);
    expect(fullGenerations).toBe(0);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flatMap(value => value.match(marker) ?? [])).toEqual(turns.map(turn => `[record:${record.id}#${turn.id}]`));
    expect(chunks.findIndex(value => value.includes(first))).toBeLessThan(chunks.findIndex(value => value.includes(last)));
    expect(merged).toContain(firstRef);
    expect(merged).toContain(lastRef);
    expect(merged.indexOf(firstSummary)).toBeLessThan(merged.indexOf(lastSummary));
    expect(starts).toEqual([]);

    const citeFirst = summary.getByRole('link',{name:/원문 · 00:00:00/});
    const citeLast = summary.getByRole('link',{name:/원문 · 02:59:42/});
    await expect(citeFirst).toHaveAttribute('href',`#record:${record.id}#turn-0`);
    await expect(citeLast).toHaveAttribute('href',`#record:${record.id}#turn-${lastIndex}`);
    await expect(summary.getByRole('link')).toHaveCount(2);
    await citeFirst.click();
    await expect(page.getByTestId('transcript-turn').filter({hasText:first})).toBeFocused();
    await citeLast.click();
    await expect(page.getByTestId('transcript-turn').filter({hasText:last})).toBeFocused();
    await page.reload();
    await expect(summary).toContainText(lastSummary);
    await expect(citeLast).toHaveAttribute('href',`#record:${record.id}#turn-${lastIndex}`);
  },(url,payload) => {
    const {source} = JSON.parse(payload.input);
    const oversized = (source.match(marker)?.length ?? 0) > 320;
    if (new URL(url).pathname.endsWith('/input_tokens')) {
      if (oversized) fullTokenCounts++;
      return Response.json({input_tokens:oversized ? 399_990 : 500});
    }
    if (oversized) {
      fullGenerations++;
      return Response.json({error:{code:'context_length_exceeded'}},{status:400});
    }
    if (source.includes(firstSummary) && source.includes(lastSummary)) {
      merged = source;
      return completion(`# 변경 결정\n- ${firstSummary} ${firstRef}\n- ${lastSummary} ${lastRef}\n가짜 인용 [record:${record.id}#nonexistent]`);
    }
    chunks.push(source);
    const decisions = [source.includes(first) && `${firstSummary} ${firstRef}`, source.includes(last) && `${lastSummary} ${lastRef}`];
    return completion(decisions.filter(Boolean).join('\n') || '관련 변경 결정 없음');
  });
});
