export type OkResult<TValue> = {
  readonly ok: true;
  readonly value: TValue;
};

export type ErrResult<TError> = {
  readonly ok: false;
  readonly error: TError;
};

export type Result<TValue, TError> = OkResult<TValue> | ErrResult<TError>;

export function ok<TValue>(value: TValue): OkResult<TValue> {
  return { ok: true, value };
}

export function err<TError>(error: TError): ErrResult<TError> {
  return { ok: false, error };
}

export type SomeOption<TValue> = {
  readonly present: true;
  readonly value: TValue;
};

export type NoneOption = {
  readonly present: false;
};

export type Option<TValue> = SomeOption<TValue> | NoneOption;

const NONE_INSTANCE: NoneOption = { present: false };

export function some<TValue>(value: TValue): SomeOption<TValue> {
  return { present: true, value };
}

export function none(): NoneOption {
  return NONE_INSTANCE;
}

export function fromNullable<TValue>(value: TValue | null | undefined): Option<TValue> {
  if (value === null || value === undefined) {
    return NONE_INSTANCE;
  }

  return { present: true, value };
}
