function writeLine(message = ''): void {
  console.log(message);
}

function writeError(message: string, detail?: string): void {
  if (detail) {
    console.error(`${message} ${detail}`);
  } else {
    console.error(message);
  }
}

export const log = {
  info: (message: string): void => writeLine(message),
  error: (message: string, detail?: string): void => writeError(message, detail),
};

export const print = {
  info: (message: string): void => writeLine(message),
  warning: (message: string): void => writeLine(`Warning: ${message}`),
  error: (message: string): void => writeError(message),
  success: (message: string): void => writeLine(message),
  newline: (): void => writeLine(),
  header: (message: string): void => writeLine(message),
  item: (message: string): void => writeLine(`- ${message}`),
  indent: (message: string): void => writeLine(`  ${message}`),
};
