// The model enforces its own token budget. This independent HTTP limit bounds local memory use.
export const summaryRequestBytes = 8 * 1024 * 1024;
export const summaryContextTooLarge = 'summary_context_too_large';
