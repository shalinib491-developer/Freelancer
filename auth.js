const form = document.querySelector('#authForm');
const nameField = document.querySelector('#nameField');
const nameInput = document.querySelector('#nameInput');
const emailInput = document.querySelector('#emailInput');
const passwordInput = document.querySelector('#passwordInput');
const message = document.querySelector('#authMessage');
const submit = document.querySelector('#authSubmit');
const title = document.querySelector('#authTitle');
const intro = document.querySelector('#authIntro');
const modeToggle = document.querySelector('#modeToggle');
const switchPrompt = document.querySelector('#switchPrompt');
const passwordHint = document.querySelector('#passwordHint');
let mode = 'login';

async function existingSession() {
  try {
    const response = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' });
    if (response.ok) window.location.replace('/');
  } catch (_) {}
}
function setMode(next) {
  mode = next;
  const registering = mode === 'register';
  title.textContent = registering ? 'Create your account.' : 'Welcome back.';
  intro.textContent = registering ? 'Set up your private freelancer workspace.' : 'Sign in to continue to your project.';
  submit.innerHTML = registering ? 'Create account <span aria-hidden="true">→</span>' : 'Sign in <span aria-hidden="true">→</span>';
  modeToggle.textContent = registering ? 'Sign in instead' : 'Create an account';
  switchPrompt.textContent = registering ? 'Already have an account?' : 'New to Scopewise?';
  nameField.classList.toggle('hidden', !registering);
  nameInput.required = registering;
  passwordInput.autocomplete = registering ? 'new-password' : 'current-password';
  passwordInput.placeholder = registering ? 'Create a strong password' : 'Enter your password';
  passwordHint.classList.toggle('hidden', !registering);
  message.textContent = '';
  message.classList.remove('success');
  passwordInput.value = '';
  if (registering) nameInput.focus(); else emailInput.focus();
}

modeToggle.addEventListener('click', () => setMode(mode === 'login' ? 'register' : 'login'));
document.querySelector('#passwordToggle').addEventListener('click', event => {
  const button = event.currentTarget;
  const reveal = passwordInput.type === 'password';
  passwordInput.type = reveal ? 'text' : 'password';
  button.textContent = reveal ? 'Hide' : 'Show';
  button.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
  button.setAttribute('aria-pressed', String(reveal));
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  message.textContent = '';
  message.classList.remove('success');
  const password = passwordInput.value;
  if (mode === 'register' && [...password].length < 12) {
    message.textContent = 'Choose a password with at least 12 characters.';
    passwordInput.focus();
    return;
  }
  const endpoint = mode === 'register' ? '/api/auth/register' : '/api/auth/login';
  const body = { email: emailInput.value.trim(), password };
  if (mode === 'register') body.name = nameInput.value.trim();
  submit.disabled = true;
  submit.setAttribute('aria-busy', 'true');
  submit.textContent = mode === 'register' ? 'Creating account…' : 'Signing in…';
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) {
      message.textContent = result.error || 'Unable to sign in. Try again.';
      passwordInput.select();
      return;
    }
    message.classList.add('success');
    message.textContent = mode === 'register' ? 'Account created. Opening your workspace…' : 'Signed in. Opening your workspace…';
    window.location.replace('/');
  } catch (_) {
    message.textContent = 'Could not connect to Scopewise. Check that the server is running.';
  } finally {
    submit.disabled = false;
    submit.removeAttribute('aria-busy');
    submit.innerHTML = mode === 'register' ? 'Create account <span aria-hidden="true">→</span>' : 'Sign in <span aria-hidden="true">→</span>';
  }
});

existingSession();
