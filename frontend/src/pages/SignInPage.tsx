import { useState, type FormEvent } from 'react';
import { Brand } from '../components/AppLayout';
import { errorMessage, signIn } from '../app/api';

export function SignInPage({ onSignedIn, expired }: {
  onSignedIn: (session: Awaited<ReturnType<typeof signIn>>) => void;
  expired: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setPending(true);
    setError('');
    try {
      onSignedIn(await signIn({ email: String(data.get('email')).trim(), password: String(data.get('password')) }));
    } catch (failure) {
      setError(errorMessage(failure));
      setPending(false);
    }
  }
  return (
    <main className="sign-in-layout">
      <section className="sign-in-card" aria-labelledby="page-title">
        <div className="brand"><Brand /></div>
        <h1 id="page-title">Sign in</h1>
        {expired && <p className="notice" role="status">Your session ended. Sign in to continue.</p>}
        <form className="form-stack" onSubmit={submit}>
          <label>Email<input name="email" type="email" required autoComplete="username" /></label>
          <label>Password<input name="password" type="password" required autoComplete="current-password" /></label>
          {error && <p className="notice error" role="alert">{error}</p>}
          <button disabled={pending}>{pending ? 'Signing in…' : 'Sign in'}</button>
        </form>
      </section>
    </main>
  );
}
