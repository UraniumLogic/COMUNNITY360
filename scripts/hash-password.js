const crypto = require('node:crypto');
if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
  console.error('Ejecuta este comando desde una terminal interactiva para no mostrar la contraseña.');
  process.exit(1);
}

process.stdout.write('Escribe la contraseña docente del curso (entrada oculta): ');
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.setEncoding('utf8');

let password = '';
process.stdin.on('data', (key) => {
  if (key === '\u0003') {
    process.stdout.write('\nCancelado.\n');
    process.exit(130);
  }
  if (key === '\r' || key === '\n') {
    process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write('\n');
    if (!password) {
      console.error('La contraseña no puede estar vacía.');
      process.exitCode = 1;
      return;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    password = '';
    console.log(`TEACHER_PASSWORD_SALT=${salt}`);
    console.log(`TEACHER_PASSWORD_HASH=${hash}`);
    console.log('Copia esas dos líneas a .env. No se guardó la contraseña.');
    return;
  }
  if (key === '\u007f' || key === '\b') {
    password = password.slice(0, -1);
    return;
  }
  if (!key.startsWith('\u001b')) password += key;
});
