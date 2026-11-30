/** @typedef {'soniox' | 'gpt-live-transcribe'} TranscriptionModel */
/** @type {TranscriptionModel} */
export const DEFAULT_TRANSCRIPTION_MODEL = 'gpt-live-transcribe';
/** @type {readonly TranscriptionModel[]} */
export const TRANSCRIPTION_MODELS = Object.freeze([DEFAULT_TRANSCRIPTION_MODEL,'soniox']);
/** @param {unknown} value @returns {value is TranscriptionModel} */
export const isTranscriptionModel = value => value === 'soniox' || value === 'gpt-live-transcribe';
