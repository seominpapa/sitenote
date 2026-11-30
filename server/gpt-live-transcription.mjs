export const gptTranscriptionUrl = 'wss://api.openai.com/v1/realtime?intent=transcription';
export const gptTranscriptionConfig = Object.freeze({
  type:'session.update',
  session:{type:'transcription',audio:{input:{
    format:{type:'audio/pcm',rate:24_000},transcription:{model:'gpt-live-transcribe',languages:['ko','en'],delay:'medium'},turn_detection:null,
  }}},
});

const perMs = 24;
const minimum = 100 * perMs;
const quietLimit = 900 * perMs;
const segmentLimit = 20_000 * perMs;
const pendingLimit = 32;
const textLimit = 12_000;
const itemId = value => typeof value === 'string' && /^[\w-]{1,128}$/u.test(value);

function speechPresent(pcm) {
  let power = 0;
  for (let at=0; at<pcm.length; at+=2) power += pcm.readInt16LE(at)**2;
  return power > pcm.length / 2 * 250**2;
}

export function createGptTranscription(send, {onText,onDrained,onSpeech}, speechDetector = speechPresent) {
  const pending = [];
  const byItem = new Map();
  const awaitingAck = new Map();
  const earlyResults = new Map();
  const settled = new Set();
  let lastAck = null;
  let lastSequence = 0;
  let samples = 0;
  let active;
  let continuation;
  let finishing = false;
  let closed = false;
  let missed = false;

  function drained(ok) {
    if (closed) return;
    closed = true;
    onDrained(ok);
  }

  function output(segment, text, final) {
    onText({sequence:segment.sequence, startMs:segment.start / perMs,
      endMs:segment.voiceEnd / perMs, text, final, question:segment.question,
      continues:final && Boolean(segment.continues)});
  }

  function flushResults() {
    while (pending[0]?.complete) {
      const segment = pending.shift();
      if (segment.id) {
        byItem.delete(segment.id);
        settled.add(segment.id);
        if (settled.size > pendingLimit) settled.delete(settled.values().next().value);
      }
      output(segment, segment.text, true);
    }
    if (finishing && !pending.length) drained(!missed);
  }

  function append(segment, pcm) {
    const message = {type:'input_audio_buffer.append',audio:pcm.toString('base64')};
    if (segment.ready) send(message);
    else {
      segment.queued.push(message);
      if (segment.end - segment.start < minimum) return;
      segment.ready = true;
      onSpeech?.({sequence:segment.sequence,question:segment.question});
      for (const queued of segment.queued) send(queued);
      segment.queued = [];
    }
  }

  function commit(continues = false) {
    const segment = active;
    active = undefined;
    if (!segment?.ready) return;
    if (pending.length >= pendingLimit) return drained(false);
    segment.continues = continues;
    if (continues) continuation = {question:segment.question, at:segment.voiceEnd};
    pending.push(segment);
    send({type:'input_audio_buffer.commit'});
  }

  function closeContinuation() {
    const prior = continuation;
    continuation = undefined;
    if (!prior || closed) return;
    if (pending.length >= pendingLimit) return drained(false);
    pending.push({sequence:++lastSequence, start:prior.at, voiceEnd:prior.at, question:prior.question, text:'', complete:true});
    flushResults();
  }

  function push(pcm, {question, suppressed} = {}) {
    if (closed || finishing || !Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2) return;
    const start = samples;
    samples += pcm.length / 2;
    if (suppressed || (active && active.question !== question)) commit();
    if (continuation && (suppressed || continuation.question !== question)) closeContinuation();
    if (closed || suppressed) return;
    const speech = speechDetector(pcm);
    for (let pos = start; pos < samples;) {
      if (!active) {
        if (!speech) {
          if (continuation && samples - continuation.at >= quietLimit) closeContinuation();
          return;
        }
        continuation = undefined;
        active = {sequence:++lastSequence, start:pos, end:pos, voiceEnd:pos, question, queued:[]};
      }
      const hardEnd = active.start + segmentLimit;
      const quietEnd = speech ? Number.POSITIVE_INFINITY : active.voiceEnd + quietLimit;
      const next = Math.min(samples, hardEnd, quietEnd);
      active.end = next;
      if (speech) active.voiceEnd = next;
      if (next > pos) append(active, pcm.subarray((pos-start)*2, (next-start)*2));
      if (next >= quietEnd) commit();
      else if (next >= hardEnd) commit(true);
      if (closed) return;
      pos = next;
    }
  }

  function applyResult(segment, event) {
    if (!segment || segment.complete) return;
    if (event.type.endsWith('.failed')) {
      missed = true;
      segment.text = '';
      segment.complete = true;
      flushResults();
    } else if (event.type.endsWith('.completed')) {
      segment.text = (typeof event.transcript === 'string' ? event.transcript : '').slice(0,textLimit).trim();
      segment.complete = true;
      flushResults();
    } else if (typeof event.delta === 'string' && event.delta.length) {
      segment.partial = ((segment.partial ?? '') + event.delta).slice(0,textLimit);
      output(segment,segment.partial,false);
    }
  }

  function acknowledge(event) {
    if (byItem.has(event.item_id) || event.item_id === lastAck) return;
    if (!pending.some(segment => !segment.id && !segment.complete)) return;
    if (awaitingAck.size >= pendingLimit) return drained(false);
    awaitingAck.set(event.item_id, event);
    while (!closed) {
      const target = pending.find(segment => !segment.id && !segment.complete);
      if (!target) break;
      // ACK carries the preceding item's ID; a later ACK can be buffered until its predecessor arrives.
      const ack = [...awaitingAck.values()].find(candidate => candidate.item_id === target.provisional ||
        candidate.previous_item_id === lastAck || candidate.previous_item_id === undefined);
      if (!ack) break;
      if (target.provisional && target.provisional !== ack.item_id) {
        target.partial = '';
        output(target,'',false);
      }
      awaitingAck.delete(ack.item_id);
      target.id = ack.item_id;
      lastAck = target.id;
      byItem.set(target.id,target);
      const early = earlyResults.get(target.id);
      if (early) {
        earlyResults.delete(target.id);
        applyResult(target,early);
      }
    }
  }

  function receive(event) {
    if (closed || !event || typeof event.type !== 'string' || !itemId(event.item_id)) return;
    const {item_id:id, type} = event;
    if (settled.has(id)) return;
    if (type === 'input_audio_buffer.committed') return acknowledge(event);
    if (type !== 'conversation.item.input_audio_transcription.delta' &&
        type !== 'conversation.item.input_audio_transcription.completed' &&
        type !== 'conversation.item.input_audio_transcription.failed') return;
    const committed = byItem.get(id);
    if (committed) return applyResult(committed,event);
    if (type.endsWith('.delta')) {
      const unresolved = pending.filter(segment => !segment.id && !segment.complete);
      const candidate = unresolved.find(segment => segment.provisional === id) ??
        (unresolved.length === 0 ? active : !active && unresolved.length === 1 ? unresolved[0] : undefined);
      if (candidate?.ready && (!candidate.provisional || candidate.provisional === id)) {
        candidate.provisional = id;
        applyResult(candidate,event);
      }
      return;
    }
    if (earlyResults.size < pendingLimit && pending.some(segment => !segment.id && !segment.complete)) {
      earlyResults.set(id,event);
    }
  }

  function finish() {
    if (closed || finishing) return;
    commit();
    closeContinuation();
    finishing = true;
    flushResults();
  }

  return {push,receive,finish};
}
