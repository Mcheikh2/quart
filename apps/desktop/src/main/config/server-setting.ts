/**
 * The Quart server the app talks to: the build's default (`QUART_API_URL`), unless the person
 * set another one in "Advanced" while signed out. The API client reads `url` on every request;
 * the tracker validates, saves and loads the custom address (config.json next to the outbox).
 */
export class ServerSetting {
  private custom: string | null = null

  constructor(readonly defaultUrl: string) {}

  get url(): string {
    return this.custom ?? this.defaultUrl
  }

  get isDefault(): boolean {
    return this.custom === null
  }

  /** An already validated address, or null for the default. */
  set(url: string | null): void {
    this.custom = url === null || url === this.defaultUrl ? null : url
  }
}
