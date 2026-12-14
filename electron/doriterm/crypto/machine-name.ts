
const ID_SYMBOLS = /^[0123456789bcdfghjkmnpqrstvwxyz]*$/;

export const idShaped = (name: string): boolean => /^t[1-9]/.test(name) && ID_SYMBOLS.test(name.slice(1));

export const checkName = (name: string): boolean => /^[a-z0-9][a-z0-9._-]{0,31}$/.test(name) && !idShaped(name);
