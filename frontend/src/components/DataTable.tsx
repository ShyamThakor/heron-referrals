import type { ReactNode } from 'react';

export function DataTable({ label, columns, children }: {
  label: string;
  columns: string[];
  children: ReactNode;
}) {
  return <div className="data-table-group">
    <p className="field-help table-scroll-hint">Scroll sideways to see all columns.</p>
    <div className="referral-table-scroll data-table-scroll" role="region" aria-label={label} tabIndex={0}>
    <table className="referral-table data-table">
      <thead><tr>{columns.map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
    </div>
  </div>;
}
