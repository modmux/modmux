// The parts of `bun:ffi` that modmux uses.
declare module "bun:ffi" {
  type Pointer = number;
  type NativeType = "ptr" | "u32" | "i32" | "void";
  type Argument = Pointer | NodeJS.TypedArray | DataView;

  export function dlopen<Name extends string>(
    library: string,
    functions: Record<Name, { args: NativeType[]; returns: NativeType }>,
  ): { symbols: Record<Name, (...args: Argument[]) => number> };

  /** Keeps `data` alive only until the function that called `ptr` returns. */
  export function ptr(data: NodeJS.TypedArray | DataView): Pointer;

  /** Does not copy: the result is unusable once the native memory is freed. */
  export function toArrayBuffer(
    pointer: Pointer,
    byteOffset: number,
    byteLength: number,
  ): ArrayBuffer;
}
