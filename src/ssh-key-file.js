/* Contract: read bounded private key files without persisting their contents. */
const privateKey = /^-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----\r?\n[\s\S]+\r?\n-----END \1-----$/;

export const isPrivateKey = (secret) => privateKey.test(secret);

export async function readPrivateKeyFile(file) {
    if (file.size > 65536) throw new Error('The private key file must be 64 KB or smaller.');
    const secret = (await file.text()).trim();
    if (!isPrivateKey(secret)) throw new Error('Choose a private key in OpenSSH or PEM format.');
    return secret;
}
