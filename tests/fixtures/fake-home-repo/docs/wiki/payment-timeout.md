# 订单超时与支付回调排查

当出现 `ORDER_PAY_CALLBACK_TIMEOUT` 或 `504 Gateway Timeout` 时，通常由以下模块引起：

1. `order-settlement`：`src/orders/settlement.ts` 中幂等锁等待超过 15 秒。
2. `payment-gateway`：`src/payments/webhook.ts` 未及时确认回调 ACK。
