import { memo, useEffect, useMemo, useState } from "react";
import { MAX_COLUMNS, MAX_ROWS, SCAN_CHUNK, readCsv, type Csv } from "./csv";

// null means plain text. Only large files need a loading state (undefined).
export function useCsv(name: string, text: string | null) {
  const input = useMemo(() => text && /\.[ct]sv$/i.test(name) && !text.slice(0, 8000).includes("\0")
    ? { text, tsv: /\.tsv$/i.test(name) } : null, [name, text]);
  const small = useMemo(() => {
    if (!input) return null;
    if (input.text.length > SCAN_CHUNK) return undefined;
    const step = readCsv(input.text, input.tsv).next();
    return step.done ? step.value : undefined;
  }, [input]);
  const [result, setResult] = useState<{ input: typeof input; csv: Csv | null }>();
  useEffect(() => {
    if (!input || small !== undefined) {
      setResult(undefined);
      return;
    }
    const scan = readCsv(input.text, input.tsv);
    let timer: ReturnType<typeof setTimeout>;
    function chunk() {
      const step = scan.next();
      if (step.done) setResult({ input, csv: step.value });
      else timer = setTimeout(chunk, 0);
    }
    chunk();
    return () => clearTimeout(timer);
  }, [input, small]);
  return small === undefined && result?.input === input ? result.csv : small;
}

export function csvRegion(name: string) {
  return { className: "output-body csv", tabIndex: 0, role: "region", "aria-label": "Table " + name };
}

const number = (n: number) => n.toLocaleString("en-US");
export const CsvTable = memo(function CsvTable({ csv, name, download }: { csv: Csv; name: string; download: string }) {
  const { rows, columns, count, numeric } = csv;
  const link = <a href={download} download={name}>Download the file</a>;
  const more = count === null ? <>More rows are not shown. {link} to see them all.</>
    : count === 0 ? "There are no rows under the header."
    : count > MAX_ROWS ? <>{count === MAX_ROWS + 1 ? "1 more row is" : number(count - MAX_ROWS) + " more rows are"} not shown. {link} to see all {number(count)}.</>
    : null;
  function cells(row: string[], i: number) {
    return row.map((cell, j) => {
      const scope = i === 0 ? "col" : j === 0 ? "row" : undefined;
      const Cell = scope ? "th" : "td";
      const quoted = csv.quotedCells.has(i * MAX_COLUMNS + j);
      return <Cell key={j} scope={scope} data-quoted={quoted || undefined} className={numeric[j] ? "n" : undefined}>
        <div>{cell}</div>
      </Cell>;
    });
  }
  return <>
    <table className="csv-table" data-separator={csv.sep}>
      <thead><tr>{cells(rows[0], 0)}</tr></thead>
      <tbody>{rows.slice(1).map((row, i) => <tr key={i}>{cells(row, i + 1)}</tr>)}</tbody>
    </table>
    {(more || columns > MAX_COLUMNS) && <p className="csv-more">{more}{columns > MAX_COLUMNS && ` Only the first ${MAX_COLUMNS} of ${number(columns)} columns are shown.`}</p>}
  </>;
});
