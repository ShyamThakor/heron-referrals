export function Loading({ children }: { children: string }) {
  return <p className="notice" role="status">{children}</p>;
}

export function ReadError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="notice error">
      <p role="alert">{message}</p>
      <button type="button" className="secondary" onClick={retry}>Try again</button>
    </div>
  );
}
