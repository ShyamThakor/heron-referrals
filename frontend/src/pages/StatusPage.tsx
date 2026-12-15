export function StatusPage() {
  return (
    <main>
      <section className="status-card" aria-labelledby="page-title">
        <div className="status-indicator" aria-hidden="true" />
        <p className="eyebrow">Heron Referrals</p>
        <h1 id="page-title">Frontend is running</h1>
        <p className="description">
          The Step 1 application infrastructure is up and ready for the next stage.
        </p>
      </section>
    </main>
  );
}
