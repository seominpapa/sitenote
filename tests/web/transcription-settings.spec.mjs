import { expect, test } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../server/app.mjs';

test('personal and meeting transcription choices persist independently and check the selected provider before starting', async ({page}) => {
  const server = createApp({accessToken:randomBytes(32).toString('hex'),openaiKey:'test-purpose-only',
    webRoot:process.env.SITENOTE_WEB_TEST_ROOT || fileURLToPath(new URL('../../dist/web',import.meta.url))});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    let providers = {live:true,text:true,soniox:false};
    let sockets = 0;
    const starts = [];
    const utterance = '금요일 오전에 자재를 확인합니다.';
    const followupAnswer = '점검을 담당할 사람은 김 과장입니다.';
    const transcriptMessage = (streamId,text) => ({type:'transcription',streamId,sequence:1,offsetMs:0,startMs:400,
      text,final:true,question:false});
    await page.addInitScript(() => {
      window.speechSynthesis.speak = utterance => queueMicrotask(() => utterance.dispatchEvent(new Event('end')));
    });
    await page.route('**/health',route => route.fulfill({json:{ok:true,providers}}));
    await page.route('**/summary',route => route.fulfill({json:{markdown:'## 자재 확인 일정',questions:[]}}));
    await page.routeWebSocket('**/stream',socket => {
      sockets++;
      let mode;
      let consentSent = false;
      socket.onMessage(raw => {
        const event = JSON.parse(raw);
        if (event.type === 'start') {
          mode = event.mode;
          starts.push(event);
          socket.send(JSON.stringify({type:'ready',scope:'meeting',plansSearch:true}));
          if (event.mode === 'meeting' && event.transcriptionModel === 'gpt-live-transcribe') {
            socket.send(JSON.stringify(transcriptMessage('test-stream',utterance)));
          }
          if (event.mode === 'followup') {
            socket.send(JSON.stringify({type:'ready',scope:'live'}));
            if (event.transcriptionModel === 'gpt-live-transcribe') {
              socket.send(JSON.stringify(transcriptMessage('followup-stream',followupAnswer)));
            }
          }
        } else if (event.type === 'audio' && mode === 'consent' && !consentSent) {
          consentSent = true;
          socket.send(JSON.stringify({type:'consent',accepted:true}));
        } else if (event.type === 'finish') {
          socket.send(JSON.stringify({type:'finished',flushed:true}));
        }
      });
    });
    const settings = page.getByRole('button',{name:'설정',exact:true});
    const home = page.getByRole('button',{name:'Sitenote 홈',exact:true});
    const personal = page.getByRole('combobox',{name:'개인 녹음 전사 모델',exact:true});
    const meeting = page.getByRole('combobox',{name:'회의 녹음 전사 모델',exact:true});
    const start = async (label,title) => {
      await page.getByLabel(`${label} 제목`,{exact:true}).fill(title);
      await page.getByRole('button',{name:`${label} 시작`,exact:true}).click();
    };
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await settings.click();
    await expect(personal).toHaveValue('gpt-live-transcribe');
    await expect(meeting).toHaveValue('gpt-live-transcribe');
    await expect(page.getByText(/GPT-Live-Transcribe.*화자.*구분하지 않습니다/)).toBeVisible();
    const sonioxHelp = page.getByRole('button',{name:'Soniox 회의 화자 분리 안내'});
    const sonioxBubble = page.getByText(/각자 마이크를 사용하는 것을 권장합니다/);
    await personal.selectOption('soniox');
    await expect(sonioxHelp).toHaveCount(0);
    await personal.selectOption('gpt-live-transcribe');
    await meeting.selectOption('soniox');
    await expect(sonioxHelp).toHaveAttribute('aria-expanded','true');
    await expect(sonioxBubble).toContainText('발언을 직접 들으면서 잘못 구분된 화자를 정정할 수 있습니다.');
    await sonioxHelp.press('Escape');
    await expect(sonioxBubble).toBeHidden();
    await sonioxHelp.click();
    await expect(sonioxBubble).toBeVisible();
    await page.reload();
    await settings.click();
    await expect(personal).toHaveValue('gpt-live-transcribe');
    await expect(meeting).toHaveValue('soniox');
    expect(sockets).toBe(0);

    await home.click();
    await expect(page.getByText('로컬 서버 연결됨',{exact:true})).toBeVisible();
    await start('회의','Soniox 키가 없는 회의');
    await expect(page.getByText(/Soniox API 키를 입력하고 저장하세요/)).toBeVisible();
    expect(sockets).toBe(0);
    await home.click();
    await start('개인 대화','OpenAI만으로 녹음');
    await expect.poll(() => starts[0]).toMatchObject({mode:'personal',transcriptionModel:'gpt-live-transcribe'});
    await expect(page.getByText('개인 대화 녹음 · GPT-Live-Transcribe 전사',{exact:true})).toBeVisible();
    await page.getByRole('button',{name:'녹음 종료',exact:true}).click();
    await expect(page.getByRole('button',{name:'녹음 종료',exact:true})).toHaveCount(0);

    providers = {live:false,text:false,soniox:true};
    await page.reload();
    await expect(page.getByText('로컬 서버 연결됨',{exact:true})).toBeVisible();
    await start('개인 대화','OpenAI 키가 없는 녹음');
    await expect(page.getByText(/OpenAI API 키를 입력하고 저장하세요/)).toBeVisible();
    expect(sockets).toBe(1);
    await home.click();
    await start('회의','Soniox만으로 녹음');
    await expect.poll(() => starts[1]).toMatchObject({mode:'meeting',transcriptionModel:'soniox'});
    await page.getByRole('button',{name:'녹음 종료',exact:true}).click();
    await expect(page.getByRole('button',{name:'녹음 종료',exact:true})).toHaveCount(0);
    await settings.click();
    await meeting.selectOption('gpt-live-transcribe');
    await personal.selectOption('soniox');
    await page.reload();
    await settings.click();
    await expect(personal).toHaveValue('soniox');
    await expect(meeting).toHaveValue('gpt-live-transcribe');
    await expect(sonioxHelp).toHaveCount(0);
    providers = {live:true,text:true,soniox:false};
    await page.reload();
    await expect(page.getByText('로컬 서버 연결됨',{exact:true})).toBeVisible();
    await start('회의','OpenAI만으로 회의 녹음');
    await expect.poll(() => starts[2]).toMatchObject({mode:'meeting',transcriptionModel:'gpt-live-transcribe'});
    await expect(page.getByText('회의 녹음 · GPT-Live-Transcribe 전사',{exact:true})).toBeVisible();
    const transcript = page.getByTestId('transcript-turn').filter({hasText:utterance});
    await expect(transcript.getByText('발언자 미확인',{exact:true})).toBeVisible();
    await expect(transcript.getByText(/\(화자 \d+\)/)).toHaveCount(0);
    await page.getByRole('button',{name:'녹음 종료',exact:true}).click();
    await expect.poll(() => starts[3]).toMatchObject({mode:'consent',transcriptionModel:'gpt-live-transcribe'});
    await expect.poll(() => starts[4]).toMatchObject({mode:'followup',transcriptionModel:'gpt-live-transcribe'});
    await expect(page.getByTestId('followup-transcription-status')).toContainText('GPT-Live-Transcribe');
    const supplemental = page.getByTestId('transcript-turn').filter({hasText:followupAnswer});
    await expect(supplemental.getByText('참가자 답변 · 발언자 미확인',{exact:true})).toBeVisible();
    await expect(supplemental.getByText(/\(화자 \d+\)/)).toHaveCount(0);
    await page.getByRole('button',{name:'녹음 종료',exact:true}).click();
    await expect(page.getByRole('heading',{name:'회의 후 보충 질문 · 1개 발언'})).toBeVisible();
    await expect(supplemental.getByText(followupAnswer,{exact:true})).toBeVisible();

    await settings.click();
    await meeting.selectOption('soniox');
    providers = {live:true,text:true,soniox:true};
    await page.reload();
    await page.getByTestId('record-item').filter({hasText:'OpenAI만으로 회의 녹음'}).click();
    await page.getByRole('button',{name:'보충 질문하기',exact:true}).click();
    await expect.poll(() => starts[5]).toMatchObject({mode:'followup',transcriptionModel:'soniox'});
  } finally {
    await page.close();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
});
