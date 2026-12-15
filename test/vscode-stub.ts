export const authentication = {
  getSession: async (..._args: unknown[]): Promise<undefined> => undefined,
};

export const workspace = {
  getConfiguration: () => ({
    get: () => undefined,
  }),
};

export const window = {
  state: { focused: true },
  createOutputChannel: () => ({
    appendLine: () => undefined,
    show: () => undefined,
    dispose: () => undefined,
  }),
};
