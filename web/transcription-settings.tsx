import React, { useId, useState } from 'react';
import { DEFAULT_TRANSCRIPTION_MODEL, TRANSCRIPTION_MODELS, isTranscriptionModel, type TranscriptionModel } from '../server/transcription-models.mjs';

const recordingModes = ['personal','meeting'] as const;
type RecordingMode = typeof recordingModes[number];
export type TranscriptionPreferences = Readonly<Record<RecordingMode, TranscriptionModel>>;
export type ChangeTranscriptionPreference = (mode: RecordingMode, model: TranscriptionModel) => void;

const storageKey = (mode: RecordingMode) => `sitenote:transcription-model:${mode}`;
const modeLabels = {personal:'개인 녹음 전사 모델',meeting:'회의 녹음 전사 모델'};
export const transcriptionModelName: Record<TranscriptionModel, string> = {
  soniox:'Soniox','gpt-live-transcribe':'GPT-Live-Transcribe',
};

function loadModel(mode: RecordingMode): TranscriptionModel {
  try {
    const value = localStorage.getItem(storageKey(mode));
    if (isTranscriptionModel(value)) return value;
  } catch { /* Storage may not be available; keep the default. */ }
  return DEFAULT_TRANSCRIPTION_MODEL;
}

export function loadTranscriptionPreferences(): TranscriptionPreferences {
  return {personal:loadModel('personal'),meeting:loadModel('meeting')};
}

export function saveTranscriptionPreference(mode: RecordingMode, model: TranscriptionModel) {
  localStorage.setItem(storageKey(mode),model);
}

function SonioxMeetingHelp() {
  const id = useId();
  const [open,setOpen] = useState(true);
  return <div className="transcription-model-help">
    <button type="button" className="audio-option-help" aria-label="Soniox 회의 화자 분리 안내"
      aria-controls={id} aria-expanded={open} onClick={() => setOpen(value => !value)}
      onKeyDown={event => { if (event.key === 'Escape') setOpen(false); }}>
      <span aria-hidden="true">?</span>
    </button>
    <p id={id} className="audio-option-bubble" hidden={!open}>
      한 대의 마이크를 함께 쓰면 Soniox가 세 명 이상의 화자를 구분하기 어려울 수 있습니다. 세 명 이상 참석하는 회의에서는 각자 마이크를 사용하는 것을 권장합니다.
      회의 시작 전 ‘원본 음성 보관’을 켜면, 회의가 끝난 뒤 발언을 직접 들으면서 잘못 구분된 화자를 정정할 수 있습니다.
    </p>
  </div>;
}

export function TranscriptionSettings({ preferences, change, disabled }: {
  preferences: TranscriptionPreferences; change: ChangeTranscriptionPreference; disabled: boolean;
}) {
  const title = useId();
  const help = useId();
  return <section className="summary" aria-labelledby={title}>
    <h2 id={title}>실시간 전사 모델</h2>
    <p id={help}>다음 녹음부터 적용됩니다. GPT-Live-Transcribe는 화자를 구분하지 않습니다. 회의에서 화자별 기록이 필요하면 Soniox를 선택하세요.</p>
    <div className="actions voice-setting">
      {recordingModes.map(mode => <label key={mode} className="key-field">{modeLabels[mode]}
        <select aria-describedby={help} value={preferences[mode]} disabled={disabled} onChange={event => {
          const model = event.currentTarget.value;
          if (isTranscriptionModel(model)) change(mode,model);
        }}>
          {TRANSCRIPTION_MODELS.map(model => <option key={model} value={model}>
            {transcriptionModelName[model]}{model === DEFAULT_TRANSCRIPTION_MODEL ? ' (기본)' : ''}
          </option>)}
        </select>
      </label>)}
    </div>
    {preferences.meeting === 'soniox' && <SonioxMeetingHelp />}
    <p className="muted">회의 전사 모델은 회의 후 음성 동의와 보충 질문에 대한 참가자의 답변에도 적용됩니다.</p>
  </section>;
}
