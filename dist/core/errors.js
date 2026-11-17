export class AccessError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'AccessError';
        this.code = code;
    }
}
/** Thrown while compiling a policy expression the compiler does not understand. */
export class UnsupportedPolicyError extends Error {
    constructor(message) {
        super(message);
        this.name = 'UnsupportedPolicyError';
    }
}
//# sourceMappingURL=errors.js.map