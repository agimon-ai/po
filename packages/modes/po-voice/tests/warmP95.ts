export async function warmP95(label: string, measure: (index: number) => Promise<number>) {
  await measure(0);
  const samples = [];
  for (let i = 1; i <= 50; i++) samples.push(await measure(i));
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
  console.info('Offline warm p95 (50 samples)', label, p95, 'ms');
  return p95;
}
