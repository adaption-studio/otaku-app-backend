const BYTES_PER_SAMPLE = 2;

/**
 * Streaming linear-interpolation resampler for signed 16-bit little-endian mono PCM.
 *
 * The read position is tracked as an exact integer numerator over the output rate,
 * so splitting the input into arbitrary network chunks yields byte-identical output
 * (no floating-point drift at chunk boundaries). A dangling odd byte from a network
 * read is carried into the next push.
 */
export class StreamingPcm16Resampler {
  readonly #inputRateHz: number;
  readonly #outputRateHz: number;
  #pendingByte: number | undefined = undefined;
  #previousSample = 0;
  #hasPrevious = false;
  // Position in input samples, scaled by the output rate.
  #positionNumerator = 0;

  constructor(inputRateHz: number, outputRateHz: number) {
    this.#inputRateHz = inputRateHz;
    this.#outputRateHz = outputRateHz;
  }

  push(chunk: Uint8Array): Uint8Array {
    const samples = this.#decodeSamples(chunk);

    if (samples.length === 0) {
      return new Uint8Array(0);
    }

    const source = this.#withPreviousSample(samples);
    const lastIndexNumerator = (source.length - 1) * this.#outputRateHz;
    const output: number[] = [];

    while (this.#positionNumerator < lastIndexNumerator) {
      const index = Math.floor(this.#positionNumerator / this.#outputRateHz);
      const remainder = this.#positionNumerator - index * this.#outputRateHz;
      const left = source[index] ?? 0;
      const right = source[index + 1] ?? left;

      output.push(Math.round(left + ((right - left) * remainder) / this.#outputRateHz));
      this.#positionNumerator += this.#inputRateHz;
    }

    this.#positionNumerator -= lastIndexNumerator;
    this.#previousSample = source[source.length - 1] ?? 0;
    this.#hasPrevious = true;

    return encodeSamples(output);
  }

  #withPreviousSample(samples: Int16Array): Int16Array {
    if (!this.#hasPrevious) {
      return samples;
    }

    const joined = new Int16Array(samples.length + 1);

    joined[0] = this.#previousSample;
    joined.set(samples, 1);

    return joined;
  }

  #decodeSamples(chunk: Uint8Array): Int16Array {
    const bytes = this.#prependPendingByte(chunk);
    const evenLength = bytes.length - (bytes.length % BYTES_PER_SAMPLE);

    this.#pendingByte = evenLength < bytes.length ? bytes[bytes.length - 1] : undefined;

    const view = new DataView(bytes.buffer, bytes.byteOffset, evenLength);
    const samples = new Int16Array(evenLength / BYTES_PER_SAMPLE);

    for (let index = 0; index < samples.length; index += 1) {
      samples[index] = view.getInt16(index * BYTES_PER_SAMPLE, true);
    }

    return samples;
  }

  #prependPendingByte(chunk: Uint8Array): Uint8Array {
    if (this.#pendingByte === undefined) {
      return chunk;
    }

    const merged = new Uint8Array(chunk.length + 1);

    merged[0] = this.#pendingByte;
    merged.set(chunk, 1);

    return merged;
  }
}

function encodeSamples(samples: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * BYTES_PER_SAMPLE);
  const view = new DataView(bytes.buffer);

  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-32_768, Math.min(32_767, samples[index] ?? 0));

    view.setInt16(index * BYTES_PER_SAMPLE, clamped, true);
  }

  return bytes;
}
