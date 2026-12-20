import {
  Children,
  cloneElement,
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { t } from '../i18n';
import { useIsNarrow } from '../hooks';
import { analyzeTableMetrics } from '../markdown-table';

type TableCellProps = {
  children?: ReactNode;
  style?: CSSProperties;
  colSpan?: number | string;
  rowSpan?: number | string;
  'data-label'?: string;
  'data-empty'?: string;
};

type TableRowProps = { children?: ReactNode };
type TableSectionProps = { children?: ReactNode };

interface TableShape {
  headers: string[];
  rows: string[][];
  hasSpans: boolean;
}

function reactText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(reactText).join('');
  if (isValidElement(node)) {
    if (node.type === 'br') return ' ';
    return reactText((node.props as { children?: ReactNode }).children);
  }
  return '';
}

function spanCount(value: number | string | undefined): number {
  const count = typeof value === 'number' ? value : Number.parseInt(value ?? '', 10);
  return Number.isFinite(count) && count > 1 ? count : 1;
}

function cellsOf(row: ReactElement<TableRowProps>): Array<ReactElement<TableCellProps>> {
  return Children.toArray(row.props.children).filter(
    (child): child is ReactElement<TableCellProps> => isValidElement(child) && (child.type === 'th' || child.type === 'td'),
  );
}

function readTableShape(children: ReactNode): TableShape {
  const headerRows: Array<ReactElement<TableRowProps>> = [];
  const bodyRows: Array<ReactElement<TableRowProps>> = [];
  const looseRows: Array<ReactElement<TableRowProps>> = [];
  let hasSpans = false;

  const inspectSpans = (row: ReactElement<TableRowProps>) => {
    for (const cell of cellsOf(row)) {
      if (spanCount(cell.props.colSpan) > 1 || spanCount(cell.props.rowSpan) > 1) hasSpans = true;
    }
  };
  const collectRows = (node: ReactNode, target: Array<ReactElement<TableRowProps>>) => {
    Children.forEach(node, (child) => {
      if (!isValidElement(child) || child.type !== 'tr') return;
      const row = child as ReactElement<TableRowProps>;
      inspectSpans(row);
      target.push(row);
    });
  };

  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    if (child.type === 'thead') collectRows((child.props as TableSectionProps).children, headerRows);
    else if (child.type === 'tbody') collectRows((child.props as TableSectionProps).children, bodyRows);
    else if (child.type === 'tr') {
      const row = child as ReactElement<TableRowProps>;
      inspectSpans(row);
      looseRows.push(row);
    }
  });

  const headers = headerRows[0]
    ? cellsOf(headerRows[0]).map((cell) => reactText(cell.props.children))
    : [];
  const rows = [...bodyRows, ...looseRows].map((row) => cellsOf(row).map((cell) => reactText(cell.props.children)));
  return { headers, rows, hasSpans };
}

/** Empty native formatting is blank; an unfamiliar component may render an image or control. */
function cellHasContent(node: ReactNode): boolean {
  if (node === null || node === undefined || typeof node === 'boolean') return false;
  if (typeof node === 'string') return node.trim().length > 0;
  if (typeof node === 'number') return true;
  if (Array.isArray(node)) return node.some(cellHasContent);
  if (!isValidElement(node)) return false;
  if (node.type === 'img' || node.type === 'svg') return true;
  if (typeof node.type === 'function') return true;
  if (node.type === 'br') return false;
  return cellHasContent((node.props as { children?: ReactNode }).children);
}

function decorateRow(
  row: ReactElement<TableRowProps>,
  headers: string[],
  colMinWidthsPx: number[],
  headerRow: boolean,
): ReactElement<TableRowProps> {
  let column = 0;
  const decoratedChildren = Children.map(row.props.children, (child) => {
    if (!isValidElement(child) || (child.type !== 'th' && child.type !== 'td')) return child;
    const cell = child as ReactElement<TableCellProps>;
    const index = column;
    column += spanCount(cell.props.colSpan);
    const nextProps: Partial<TableCellProps> = {};

    if (child.type === 'th') {
      const style = cell.props.style;
      if (style?.minWidth === undefined && colMinWidthsPx[index] !== undefined) {
        nextProps.style = { ...style, minWidth: colMinWidthsPx[index] };
      }
    }
    if (child.type === 'td' && !headerRow) {
      nextProps['data-label'] = headers[index] ?? '';
      if (!cellHasContent(cell.props.children)) nextProps['data-empty'] = '1';
    }
    return Object.keys(nextProps).length > 0 ? cloneElement(cell, nextProps) : cell;
  });
  return cloneElement(row, {}, decoratedChildren);
}

function decorateTableChildren(
  children: ReactNode,
  headers: string[],
  colMinWidthsPx: number[],
): ReactNode {
  const decorateSection = (section: ReactElement<TableSectionProps>, headerRow: boolean) => (
    cloneElement(section, {}, Children.map(section.props.children, (child) => {
      if (!isValidElement(child) || child.type !== 'tr') return child;
      return decorateRow(child as ReactElement<TableRowProps>, headers, colMinWidthsPx, headerRow);
    }))
  );

  return Children.map(children, (child) => {
    if (!isValidElement(child)) return child;
    if (child.type === 'thead') return decorateSection(child as ReactElement<TableSectionProps>, true);
    if (child.type === 'tbody' || child.type === 'tfoot') {
      return decorateSection(child as ReactElement<TableSectionProps>, false);
    }
    if (child.type === 'tr') {
      return decorateRow(child as ReactElement<TableRowProps>, headers, colMinWidthsPx, false);
    }
    return child;
  });
}

/** Shared GFM table renderer: readable intrinsic widths, phone cards for dense tables, and a scroll contract for e2e. */
export function MarkdownTable({ node: _node, ...props }: React.ComponentProps<'table'> & { node?: unknown }) {
  const { children, style, ...tableProps } = props;
  const narrow = useIsNarrow();
  const [userMode, setUserMode] = useState<'card' | 'table' | null>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const wrapRef = useRef<HTMLDivElement>(null);

  const shape = useMemo(() => readTableShape(children), [children]);
  const metrics = useMemo(
    () => analyzeTableMetrics(shape.headers, shape.rows, shape.hasSpans),
    [shape],
  );
  const isCard = narrow && (userMode === 'card' || (userMode === null && metrics.defaultCardOnMobile));
  const showMobileBar = narrow && metrics.showMobileToggle;

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || isCard) {
      setEdges((prev) => (prev.left || prev.right ? { left: false, right: false } : prev));
      return;
    }
    const update = () => {
      const maxScrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
      const next = {
        left: el.scrollLeft > 1,
        right: el.scrollLeft < maxScrollLeft - 1,
      };
      setEdges((prev) => (prev.left === next.left && prev.right === next.right ? prev : next));
    };
    update();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(el);
    const table = el.querySelector('table');
    if (table) observer?.observe(table);
    el.addEventListener('scroll', update, { passive: true });
    return () => {
      observer?.disconnect();
      el.removeEventListener('scroll', update);
    };
  }, [isCard, shape, metrics.tableMinWidthPx]);

  const tableStyle: CSSProperties | undefined = !isCard && metrics.tableMinWidthPx !== null
    ? { ...style, minWidth: style?.minWidth ?? metrics.tableMinWidthPx }
    : style;
  const shellClass = [
    'md-table-scroll-shell',
    edges.left ? 'can-scroll-left' : '',
    edges.right ? 'can-scroll-right' : '',
  ].filter(Boolean).join(' ');
  const frameClass = `md-table-frame ${isCard ? 'is-card' : 'is-table'}`;

  return (
    <div className={frameClass} data-table-view={isCard ? 'card' : 'table'}>
      {showMobileBar && (
        <div className="md-table-bar">
          <span className="md-table-meta">{t('table.summary', metrics.colCount, metrics.rowCount)}</span>
          <span className="md-table-views" role="group" aria-label={t('table.viewMode')}>
            <button
              type="button"
              aria-pressed={isCard}
              onClick={() => setUserMode('card')}
            >
              {t('table.viewCard')}
            </button>
            <button
              type="button"
              aria-pressed={!isCard}
              onClick={() => setUserMode('table')}
            >
              {t('table.viewTable')}
            </button>
          </span>
        </div>
      )}
      <div className={shellClass}>
        <div className="md-table-wrap" ref={wrapRef}>
          <table {...tableProps} style={tableStyle}>
            {decorateTableChildren(children, shape.headers, metrics.colMinWidthsPx)}
          </table>
        </div>
      </div>
    </div>
  );
}
