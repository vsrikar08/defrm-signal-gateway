type ErrorWithCause = Error & { cause?: unknown };
type AggregateErrorLike = Error & { errors?: unknown[] };

export function formatScriptError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  const messages = collectErrorMessages(error);

  return messages.join(": ");
}

function collectErrorMessages(error: Error): string[] {
  const messages: string[] = [];
  let current: unknown = error;

  while (current instanceof Error) {
    if (current.message.length > 0) {
      messages.push(current.message);
    }

    const nestedErrors = (current as AggregateErrorLike).errors;
    if (Array.isArray(nestedErrors)) {
      for (const nestedError of nestedErrors) {
        if (nestedError instanceof Error && nestedError.message.length > 0) {
          messages.push(nestedError.message);
        }
      }
    }

    current = (current as ErrorWithCause).cause;
  }

  if (messages.length === 0) {
    messages.push(error.name);
  }

  return dedupeMessages(messages);
}

function dedupeMessages(messages: readonly string[]): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];

  for (const message of messages) {
    if (seen.has(message)) {
      continue;
    }

    seen.add(message);
    deduped.push(message);
  }

  return deduped;
}
