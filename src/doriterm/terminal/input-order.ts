/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/input-order.ts
 */

export type TerminalInput = string;

export interface InputOrder {
  readonly send: (data: TerminalInput, person?: boolean) => void;
  readonly later: (data: Promise<TerminalInput | null>) => void;
}

export function inputOrder(write: (data: TerminalInput, person: boolean) => void): InputOrder {
  let behind: Promise<void> | null = null;
  const queue = (step: () => void | Promise<void>): void => {
    const link: Promise<void> = (behind ?? Promise.resolve())
      .then(step)
      .catch((error: unknown) => console.error(`terminal input: ${String(error)}`))
      .finally(() => {
        if (behind === link) behind = null;
      });
    behind = link;
  };
  return {
    send: (data, person = true) => {
      if (behind === null) write(data, person);
      else queue(() => write(data, person));
    },
    later: (data) =>
      queue(async () => {
        const known = await data;
        if (known !== null) write(known, true);
      }),
  };
}
