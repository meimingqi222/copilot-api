import type { OAuthCallbackConfig } from "~/services/providers/callbacks/types"

/**
 * 端口与 omp 一致（54547）：上游把回跳地址登记在授权请求里，这个端口是
 * omp 用的第一个；它被占用时用别的空闲端口，客户端不关心具体是哪个。
 *
 * 定义在这里而不是 OAuth 模块里：回调配置在模块初始化时就被读取，而
 * OAuth 模块的常量此时还没初始化完（两者互相引用会撞上 TDZ）。
 */
export const OMP_PASS_CALLBACK_PORT = 54547

export const ompPassCallbackConfig: OAuthCallbackConfig = {
  port: OMP_PASS_CALLBACK_PORT,
  hostname: "127.0.0.1",
  callbackPath: "/callback",
  providerLabel: "OMP Pass",
}
