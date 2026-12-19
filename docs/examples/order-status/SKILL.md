---
name: order-status
description: "查询订单状态。用户需要按订单号在当前页面核对状态时使用。"
metadata:
  browser-agent: "1"
---

# 查询订单状态

## Inputs

- {{order}} (string, required) 订单号

## Steps

1. 在当前页面的订单列表中找到单号完全等于 {{order}} 的记录。
   - Note: 只读取页面，不提交表单、不修改订单。没有唯一记录时说明原因并停止。
2. 报告这条记录显示的订单状态和订单号，不要猜测未出现的字段。

Result text: {{order}}
