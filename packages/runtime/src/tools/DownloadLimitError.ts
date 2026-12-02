export class DownloadLimitError extends Error {
  readonly code = 'DownloadLimitExceeded';

  constructor(maxBytes: number) {
    super(`Response exceeds the ${maxBytes} byte download cap.`);
    this.name = 'DownloadLimitError';
  }
}
