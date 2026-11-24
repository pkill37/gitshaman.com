export function percentile(values: number[], quantile: number): number {
  if (!values.length) return 0;
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[
    Math.min(ordered.length - 1, Math.max(0, Math.ceil(quantile * ordered.length) - 1))
  ];
}
export function ndcg(grades: number[], idealGrades: number[], k = 10): number {
  const dcg = (values: number[]) =>
    values
      .slice(0, k)
      .reduce((sum, grade, index) => sum + (2 ** grade - 1) / Math.log2(index + 2), 0);
  const ideal = dcg([...idealGrades].sort((a, b) => b - a));
  return ideal ? dcg(grades) / ideal : grades.length === 0 ? 1 : 0;
}
export function precisionRecall(correct: number, predicted: number, expected: number) {
  return {
    precision: predicted ? correct / predicted : expected ? 0 : 1,
    recall: expected ? correct / expected : 1,
  };
}
export function compareReport(current: Record<string, number>, baseline: Record<string, number>) {
  const ratios: Record<string, number | null> = {};
  for (const [metric, value] of Object.entries(current))
    ratios[metric] =
      typeof value === 'number' &&
      Number.isFinite(value) &&
      Number.isFinite(baseline[metric]) &&
      baseline[metric] > 0
        ? value / baseline[metric]
        : null;
  return ratios;
}
