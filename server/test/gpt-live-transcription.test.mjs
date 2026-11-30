import assert from 'node:assert/strict';
import test from 'node:test';
import { createGptTranscription, gptTranscriptionConfig, gptTranscriptionUrl } from '../gpt-live-transcription.mjs';

function pcm(ms, amplitude = 1000) {
  const value = Buffer.alloc(ms * 48);
  for (let i = 0; i < value.length; i += 2) value.writeInt16LE(amplitude, i);
  return value;
}

const silence = (ms) => pcm(ms, 0);
const committed = (item_id, previous_item_id) => ({type:'input_audio_buffer.committed', item_id, previous_item_id});
const complete = (item_id, transcript) => ({type:'conversation.item.input_audio_transcription.completed', item_id, transcript});
const delta = (item_id, value) => ({type:'conversation.item.input_audio_transcription.delta', item_id, delta:value});

function fixture() {
  const messages = [], texts = [], drained = [];
  const ctrl = createGptTranscription(
    message => { messages.push(message); },
    {onText:text => texts.push(text), onDrained:ok => drained.push(ok)},
  );
  const commits = () => messages.filter(x => x.type === 'input_audio_buffer.commit');
  return {...ctrl, messages, texts, drained, commits};
}

test('uses an explicit OpenAI transcription session without server turn detection', () => {
  assert.equal(gptTranscriptionUrl, 'wss://api.openai.com/v1/realtime?intent=transcription');
  assert.deepEqual(gptTranscriptionConfig, {
    type:'session.update', session:{type:'transcription',audio:{input:{
      format:{type:'audio/pcm',rate:24000},transcription:{model:'gpt-live-transcribe',languages:['ko','en'],delay:'medium'}, turn_detection:null,
    }}},
  });
});

test('omits suppressed audio, preserves elapsed clock and skips subminimum voice before a route change', () => {
  const f = fixture();
  const suppressed = {suppressed:true};
  f.push(pcm(100, 2000), suppressed);
  f.push(silence(100));
  f.push(pcm(90, 3000));
  const question = {};
  f.push(pcm(100, 4000), {question});
  f.push(silence(200), {question});
  f.push(pcm(100, 5000), {question, ...suppressed});
  f.finish();
  assert.equal(f.commits().length, 1);
  assert.deepEqual(f.messages.filter(m => m.type === 'input_audio_buffer.append').map(m => Buffer.from(m.audio, 'base64')),
    [pcm(100, 4000), silence(200)]);
  assert.deepEqual(f.drained, []);
  f.receive(committed('item_a', null));
  f.receive(complete('item_a', ' 질문입니다. '));
  assert.equal(f.texts.length, 1);
  assert.deepEqual(f.texts[0],
    {sequence:2,startMs:290,endMs:390,text:'질문입니다.',final:true,question,continues:false});
  assert.deepEqual(f.drained, [true]);
  f.finish();
  f.receive(complete('item_a', '중복'));
  assert.deepEqual(f.drained, [true]);
  assert.equal(f.texts.length, 1);
});

test('streams live deltas and sends final text when local quiet reaches 900ms', () => {
  const f = fixture();
  f.push(pcm(100));
  f.receive(delta('item_open', '회의'));
  assert.equal(f.texts.at(-1).text, '회의');
  assert.equal(f.texts.at(-1).final, false);
  f.push(silence(899));
  assert.equal(f.commits().length, 0);
  f.push(silence(1));
  assert.equal(f.commits().length, 1);
  f.receive(committed('item_open', null));
  f.receive(complete('item_open', '회의 시작'));
  assert.equal(f.texts.at(-1).text, '회의 시작');
  assert.equal(f.texts.at(-1).final, true);
  assert.equal(f.texts.at(-1).endMs, 100);
  assert.deepEqual(f.drained, []);
  f.finish();
  assert.deepEqual(f.drained, [true]);
});

test('preserves per-question routes and emits committed text in input order despite out-of-order provider finals', () => {
  const f = fixture();
  const first = {};
  const second = {};
  f.push(pcm(100));
  f.push(pcm(100), {question:first});
  f.push(pcm(100), {question:second});
  f.finish();
  assert.equal(f.commits().length, 3);
  f.receive(committed('item_0', null));
  f.receive(committed('item_2', 'item_1'));
  f.receive(complete('item_2', '둘째'));
  f.receive(complete('item_1', '첫째'));
  f.receive(committed('item_1', 'item_0'));
  assert.deepEqual(f.texts, []);
  assert.deepEqual(f.drained, []);
  f.receive(complete('item_0', '회의'));
  assert.deepEqual(f.texts.map(({text,startMs,question}) => [text,startMs,question]), [
    ['회의',0,undefined], ['첫째',100,first], ['둘째',200,second],
  ]);
  assert.deepEqual(f.drained, [true]);
});

test('bounded utterances mark continuations without mixing question epochs', () => {
  const f = fixture();
  const question = {};
  const speech = pcm(100);
  for (let i = 0; i < 205; ++i) f.push(speech, {question});
  f.push(silence(900), {question});
  assert.equal(f.commits().length, 2);
  f.receive(committed('item_0', null));
  f.receive(committed('item_1', 'item_0'));
  f.receive(complete('item_1', ''));
  f.receive(complete('item_0', '앞부분'));
  assert.deepEqual(f.texts.map(({startMs,endMs,continues,text}) => [startMs,endMs,continues,text]),[
    [0,20_000,true,'앞부분'], [20_000,20_500,false,''],
  ]);
});

test('one failed segment does not discard a later valid transcript', () => {
  const f = fixture();
  f.push(pcm(100));
  f.push(silence(900));
  f.push(pcm(100));
  f.push(silence(900));
  f.receive(committed('item_0', null));
  f.receive(committed('item_1', 'item_0'));
  f.receive(complete('item_1', '정상 발화'));
  f.receive({type:'conversation.item.input_audio_transcription.failed', item_id:'item_0', error:{message:'private diagnostic'}});
  f.receive(complete('item_0', '뒤늦은 응답'));
  assert.deepEqual(f.drained, []);
  assert.deepEqual(f.texts.map(item => item.text), ['', '정상 발화']);
  f.finish();
  assert.deepEqual(f.drained, [false]);
});

test('completes a question after exactly the hard limit without committing silence or losing the boundary', () => {
  const f = fixture();
  const question = {};
  const speech = pcm(160);
  for (let i = 0; i < 125; ++i) f.push(speech, {question});
  f.push(pcm(120),{suppressed:true,question});
  f.finish();
  assert.equal(f.commits().length, 1);
  assert.deepEqual(f.texts, []);
  f.receive(committed('capped',null));
  f.receive(complete('capped','앞부분'));
  assert.deepEqual(f.texts.map(({sequence,text,continues,question:route}) => [sequence,text,continues,route]), [
    [1,'앞부분',true,question], [2,'',false,question],
  ]);
  assert.deepEqual(f.drained,[true]);
});
