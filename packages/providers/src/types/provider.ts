import type {
  CredentialSchema,
  CredentialValues,
  Diagnostic,
  ModelKey,
  ModelManifest,
  PriceTable,
  ProviderMeta,
  ProviderSettingsSchema,
  SettingValue,
  SpeedId,
} from "@openfield/core";
import type { ImageModel } from "./model";

// §6.2. Data shapes (ProviderMeta, CredentialSchema, …) are core schemas; these carry behaviour.

/** A plain fetch signature, so the server's wrapped fetch and test stubs both fit. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface Provider {
  readonly meta: ProviderMeta;
  readonly credentials: CredentialSchema;
  /**
   * Optional: the company's own settings panels (§0.3). Pure data, served to the settings modal as
   * is. Openfield appends its own Limits panel; an adapter never declares it.
   */
  readonly settings?: ProviderSettingsSchema;

  /** Shape-only check. Pure, no network. Drives inline Settings validation. */
  validateCredentials(values: CredentialValues): Diagnostic[];

  /** One free round-trip that proves the key works. Settings > "Check key". */
  verifyCredentials(ctx: CallContext): Promise<{ ok: true; note?: string; modelCount?: number }>;

  /** The static catalog. Pure, so the app boots and shows models with no key and no network. */
  catalog(): ModelManifest[];

  /**
   * The catalog plus any discovered ids recognise() accepts (§6.4). Throws a ProviderError when
   * discovery fails, so the registry can report it and keep serving the catalog.
   */
  listModels(ctx: CallContext): Promise<ModelManifest[]>;

  /** Optional raw discovery: every id the provider lists, recognised or not (§0.3). */
  discoverIds?(ctx: CallContext): Promise<string[]>;

  /** Does this adapter claim this provider-native id? Pure. Gates discovery. */
  recognise(modelId: string): boolean;

  /**
   * Optional: the cataloged id a preview or dated snapshot belongs to. When the key lists that id
   * too, discovery skips the variant, so the picker doesn't show one model twice. Pure.
   */
  variantOf?(modelId: string): string | undefined;

  /**
   * Binds a model to callable behaviour. Pass a manifest to bind an entry from discovery or the
   * person's own model list. Throws UnknownModelError for keys this adapter can't serve.
   */
  model(key: ModelKey, manifest?: ModelManifest): ImageModel;

  /** Optional: fetch the provider's current prices. Never applied silently (§6.9). */
  refreshPricing?(ctx: CallContext): Promise<PriceTable | null>;
}

export interface CallContext {
  /** Injected by the server; never logged. */
  credentials: CredentialValues;
  /** The only way out. The server's version adds timeouts, redacted logging and the host allow-list. */
  fetch: FetchLike;
  signal: AbortSignal;
  log: RedactingLogger;
  now: () => number;
  /** Where image bytes go in and out. Adapters never return base64 or data URLs. */
  assets: AssetSink;
  /**
   * This run's company settings, resolved for its model and frozen at submit (§0.3): every field of
   * the adapter's schema, defaults filled. Empty for calls that aren't runs. Parse what you need on
   * every call; never trust a value's shape.
   */
  settings: Readonly<Record<string, SettingValue>>;
  /** The speed to ask for, already resolved against the model's offers. "standard" outside runs. */
  speed: SpeedId;
}

export interface WrittenAsset {
  assetId: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  /** Videos only, read from the file. */
  durationMs?: number;
  hasAudio?: boolean;
}

export interface StoredAsset {
  assetId: string;
  /** Sniffed from the bytes at ingest, not the declared type. */
  mimeType: string;
  width: number;
  height: number;
  bytes: Uint8Array;
}

export interface AssetSink {
  /** Streams bytes into the ingest path (§8.5.1) and returns the written asset. */
  write(
    stream: ReadableStream<Uint8Array>,
    meta: { mimeType: string; sourceUrl?: string },
  ): Promise<WrittenAsset>;
  /**
   * Reads a stored asset for upload: a reference, an edit base or a mask. Requests carry asset ids
   * only (§0.9), so this is how an adapter gets their bytes. Not in the PRD's §6.2 sketch.
   */
  read(assetId: string): Promise<StoredAsset>;
  /**
   * Optional: a stored image, turned upright, with shapes drawn on it, for a model that reads
   * marks off the image itself (Seedream's sketch edits). Nothing is saved; the drawing exists for
   * the call.
   */
  drawMarks?(assetId: string, drawings: readonly MarkDrawing[]): Promise<StoredAsset>;
  /**
   * Optional: a saved mask (transparent where it changes) as an opaque black and white PNG at its
   * size, white where it changes, for a model that reads masks that way (Nano Banana 3).
   */
  readMaskAsBlackAndWhite?(assetId: string): Promise<StoredAsset>;
  /**
   * Optional: a file that goes with an image rather than being one (a layered SVG), kept for the
   * run like an image is and filed with the image the result names it on. Never probed or
   * thumbnailed, and only ever served as a download.
   */
  writeFile?(
    bytes: Uint8Array,
    meta: { mimeType: "image/svg+xml" },
  ): Promise<{ fileId: string; bytes: number }>;
}

/** A shape to draw onto an image. Points are fractions of the image, as on a Mark. */
export interface MarkDrawing {
  kind: "circle" | "stroke" | "arrow" | "point" | "box";
  /**
   * circle and box: two corners of its box; arrow: tail then head; stroke: every point in order;
   * point: the spot.
   */
  points: readonly { x: number; y: number }[];
  /** "#RRGGBB". */
  color: string;
  /** Line width as a fraction of the image's short side. */
  width: number;
  /** A number to draw in a badge beside the shape ("3"), for a model told about marks by number. */
  label?: string;
}

export interface RedactingLogger {
  debug(msg: string, data?: unknown): void;
  info(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  error(msg: string, data?: unknown): void;
  /** Applies the §6.11 redaction chain to any value before it is stored or displayed. */
  scrub<T>(value: T): T;
}

export class UnknownModelError extends Error {
  readonly key: string;
  constructor(key: string) {
    super(`Unknown model ${key}`);
    this.name = "UnknownModelError";
    this.key = key;
  }
}
