<?php

final class SalesService
{
    public function __construct(private OrderService $orderService)
    {
    }

    public function getSummary(string $from, string $to): array
    {
        $orders = $this->orderService->listOrdersByDateRange($from, $to, ['completed']);
        return $this->aggregate($orders, $from, $to);
    }

    public function getOrdersForExport(string $from, string $to): array
    {
        return $this->orderService->listOrdersByDateRange($from, $to, null);
    }

    private function aggregate(array $orders, string $from, string $to): array
    {
        $totalRevenue = 0;
        $itemQuantities = [];

        foreach ($orders as $o) {
            $totalRevenue += $o['total'];
            foreach ($o['items'] as $item) {
                $itemQuantities[$item['name']] = ($itemQuantities[$item['name']] ?? 0) + $item['quantity'];
            }
        }
        arsort($itemQuantities);

        $items = [];
        foreach ($itemQuantities as $name => $qty) {
            $items[] = ['name' => $name, 'quantity' => $qty];
        }

        return [
            'from' => $from,
            'to' => $to,
            'total_revenue' => $totalRevenue,
            'order_count' => count($orders),
            'items' => $items,
        ];
    }

    public function streamCsv(string $from, string $to): void
    {
        $orders = $this->getOrdersForExport($from, $to);

        header('Content-Type: text/csv; charset=UTF-8');
        header('Content-Disposition: attachment; filename="sales_' . $from . '_' . $to . '.csv"');

        $out = fopen('php://output', 'w');
        fwrite($out, "\xEF\xBB\xBF");
        fputcsv($out, ['注文ID', '日時', 'ステータス', '商品内訳', '合計', '預り金', 'お釣り', 'モード', 'オフライン', '修正回数'], escape: '');

        $statusLabel = ['completed' => '会計済み', 'cancelled' => '取消済み'];
        foreach ($orders as $o) {
            $summary = implode(', ', array_map(
                fn ($i) => "{$i['name']}×{$i['quantity']}",
                $o['items']
            ));
            fputcsv($out, array_map([self::class, 'neutralizeCsvCell'], [
                $o['id'],
                $o['created_at'],
                $statusLabel[$o['status']] ?? $o['status'],
                $summary,
                $o['total'],
                $o['received_amount'],
                $o['change_amount'],
                $o['mode'] === 'pro' ? 'プロ' : '通常',
                $o['offline'] ? 'オフライン' : '',
                $o['revision'] - 1,
            ]), escape: '');
        }
        fclose($out);
    }

    // Excel等で開いたときに数式として実行されないよう、先頭が = + - @ タブ 改行 の文字列は ' を前置する
    private static function neutralizeCsvCell($value)
    {
        if (is_string($value) && $value !== '' && strpbrk($value[0], "=+-@\t\r") !== false) {
            return "'" . $value;
        }
        return $value;
    }
}
