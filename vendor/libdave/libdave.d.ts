// TypeScript bindings for emscripten-generated code.  Automatically generated at compile time.
declare namespace RuntimeExports {
    /**
     * @param {string|null=} returnType
     * @param {Array=} argTypes
     * @param {Array=} args
     * @param {Object=} opts
     */
    function ccall(ident: any, returnType?: (string | null) | undefined, argTypes?: any[] | undefined, args?: any[] | undefined, opts?: any | undefined): any;
    let HEAPU8: Uint8Array;
}
interface WasmModule {
  _malloc(_0: number): number;
  _free(_0: number): void;
}

type EmbindString = ArrayBuffer|Uint8Array|Uint8ClampedArray|Int8Array|string;
export interface ClassHandle {
  isAliasOf(other: ClassHandle): boolean;
  delete(): void;
  deleteLater(): this;
  isDeleted(): boolean;
  // @ts-ignore - If targeting lower than ESNext, this symbol might not exist.
  [Symbol.dispose](): void;
  clone(): this;
}
export interface MediaTypeValue<T extends number> {
  value: T;
}
export type MediaType = MediaTypeValue<0>|MediaTypeValue<1>;

export interface CodecValue<T extends number> {
  value: T;
}
export type Codec = CodecValue<0>|CodecValue<1>|CodecValue<2>|CodecValue<3>|CodecValue<4>|CodecValue<5>|CodecValue<6>;

export interface LoggingSeverityValue<T extends number> {
  value: T;
}
export type LoggingSeverity = LoggingSeverityValue<0>|LoggingSeverityValue<1>|LoggingSeverityValue<2>|LoggingSeverityValue<3>|LoggingSeverityValue<4>;

export interface SignaturePrivateKey extends ClassHandle {
}

export interface TransientKeys extends ClassHandle {
  GetTransientPrivateKey(_0: number): SignaturePrivateKey | null;
  Clear(): void;
}

export interface Session extends ClassHandle {
  Init(_0: number, _1: bigint, _2: EmbindString, _3: SignaturePrivateKey | null): void;
  Reset(): void;
  SetProtocolVersion(_0: number): void;
  GetProtocolVersion(): number;
  GetLastEpochAuthenticator(): ArrayBuffer;
  SetExternalSender(_0: ArrayBuffer | ArrayBufferView | number[]): void;
  AddRecognizedUser(_0: EmbindString): void;
  RemoveRecognizedUser(_0: EmbindString): void;
  ProcessProposals(_0: ArrayBuffer | ArrayBufferView | number[]): ArrayBuffer | null;
  ProcessCommit(_0: ArrayBuffer | ArrayBufferView | number[]): { failed: boolean; ignored: boolean; rosterUpdate: Record<string, ArrayBuffer> | null };
  ProcessWelcome(_0: ArrayBuffer | ArrayBufferView | number[]): Record<string, ArrayBuffer> | null;
  GetMarshalledKeyPackage(): ArrayBuffer;
  GetKeyRatchet(_0: EmbindString): { cipherSuite: number; baseSecret: ArrayBuffer } | null;
}

export interface Encryptor extends ClassHandle {
  SetKeyRatchet(_0: { cipherSuite: number; baseSecret: ArrayBuffer | ArrayBufferView | number[] } | null): void;
  SetPassthroughMode(_0: boolean): void;
  AssignSsrcToCodec(_0: number, _1: Codec): void;
  GetProtocolVersion(): number;
  GetMaxCiphertextByteSize(_0: MediaType, _1: number): number;
  Encrypt(_0: MediaType, _1: number, _2: number, _3: number, _4: number): number;
  SetProtocolVersionChangedCallback(_0: any): void;
}

export interface Decryptor extends ClassHandle {
  TransitionToKeyRatchet(_0: { cipherSuite: number; baseSecret: ArrayBuffer | ArrayBufferView | number[] } | null): void;
  TransitionToPassthroughMode(_0: boolean): void;
  GetMaxPlaintextByteSize(_0: MediaType, _1: number): number;
  Decrypt(_0: MediaType, _1: number, _2: number, _3: number): number;
}

interface EmbindModule {
  kInitTransitionId: number;
  kDisabledVersion: number;
  MediaType: {Audio: MediaTypeValue<0>, Video: MediaTypeValue<1>};
  Codec: {Unknown: CodecValue<0>, Opus: CodecValue<1>, VP8: CodecValue<2>, VP9: CodecValue<3>, H264: CodecValue<4>, H265: CodecValue<5>, AV1: CodecValue<6>};
  LoggingSeverity: {LS_VERBOSE: LoggingSeverityValue<0>, LS_INFO: LoggingSeverityValue<1>, LS_WARNING: LoggingSeverityValue<2>, LS_ERROR: LoggingSeverityValue<3>, LS_NONE: LoggingSeverityValue<4>};
  MaxSupportedProtocolVersion(): number;
  SetLogSeverity(_0: LoggingSeverity): void;
  GetLogSeverity(): LoggingSeverity;
  SignaturePrivateKey: {};
  TransientKeys: {
    new(): TransientKeys;
  };
  Session: {
    new(_0: EmbindString, _1: EmbindString, _2: any): Session;
  };
  Encryptor: {
    new(): Encryptor;
  };
  Decryptor: {
    new(): Decryptor;
  };
}

export type MainModule = WasmModule & typeof RuntimeExports & EmbindModule;
export default function MainModuleFactory (options?: unknown): Promise<MainModule>;
