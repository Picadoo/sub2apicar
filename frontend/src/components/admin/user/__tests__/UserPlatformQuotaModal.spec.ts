import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const apiMocks = vi.hoisted(() => ({
  showError: vi.fn(),
  getPlatformQuotas: vi.fn(),
  updatePlatformQuotas: vi.fn(),
  resetPlatformQuotaWindow: vi.fn(),
  getUserAccountWindowQuotas: vi.fn(),
  setAccountWindowLimit: vi.fn(),
}))

vi.mock('@/api/admin', () => ({
  adminAPI: {
    users: {
      getPlatformQuotas: apiMocks.getPlatformQuotas,
      updatePlatformQuotas: apiMocks.updatePlatformQuotas,
      resetPlatformQuotaWindow: apiMocks.resetPlatformQuotaWindow,
    },
  },
}))

vi.mock('@/api/accountWindowQuota', () => ({
  getUserAccountWindowQuotas: apiMocks.getUserAccountWindowQuotas,
  getAccountWindowCeilings: vi.fn().mockResolvedValue({ enabled: false, ceilings: [] }),
  setAccountWindowLimit: apiMocks.setAccountWindowLimit,
  setAccountWindowCeiling: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/stores/app', () => ({
  useAppStore: () => ({
    showError: apiMocks.showError,
    showSuccess: vi.fn(),
  }),
}))

vi.mock('vue-i18n', async () => {
  const actual = await vi.importActual<typeof import('vue-i18n')>('vue-i18n')
  return {
    ...actual,
    useI18n: () => ({
      t: (key: string, params?: Record<string, string>) => {
        if (params) {
          return key.replace(/\{(\w+)\}/g, (_, k) => params[k] ?? '')
        }
        return key
      },
    }),
  }
})

vi.mock('@/components/common/BaseDialog.vue', () => ({
  default: {
    name: 'BaseDialog',
    props: ['show', 'title', 'width'],
    template: '<div v-if="show"><slot /><slot name="footer" /></div>',
  },
}))

import UserPlatformQuotaModal from '../UserPlatformQuotaModal.vue'
import { platformQuotaPlatforms } from '@/api/admin/users'

import type { PlatformQuotaUpdateItem, UserSubscription } from '@/types'

// 与后端 AllowedQuotaPlatforms 同源：平台清单中的全部具体平台。
const QUOTA_PLATFORMS = platformQuotaPlatforms()

function makeUser(overrides: { subscriptions?: UserSubscription[] } = {}) {
  return { id: 99, email: 'u@example.com', ...overrides } as any
}

/** 挂载并触发 show：false → true，确保 watch 被激活 */
async function mountAndOpen(extraProps: Record<string, unknown> = {}) {
  const w = mount(UserPlatformQuotaModal, {
    props: { show: false, user: makeUser(), ...extraProps },
  })
  await w.setProps({ show: true })
  await flushPromises()
  return w
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  apiMocks.getPlatformQuotas.mockResolvedValue({ platform_quotas: [] })
  apiMocks.updatePlatformQuotas.mockResolvedValue({ platform_quotas: [] })
  apiMocks.resetPlatformQuotaWindow.mockResolvedValue({ platform_quotas: [] })
  apiMocks.getUserAccountWindowQuotas.mockResolvedValue({ enabled: false, windows: [] })
  apiMocks.setAccountWindowLimit.mockResolvedValue(undefined)
})

describe('UserPlatformQuotaModal', () => {
  it.each([0, 4, 14, 17])('does not turn a negative limit in input %s into unlimited', async (index) => {
    const w = await mountAndOpen()
    for (const selector of w.get('[data-testid="platform-quota-table"]').findAll('select')) {
      await selector.setValue('limited')
    }
    await w.findAll('input[type=number]')[index].setValue('-1')
    await w.findAll('button').find(b => b.text() === 'admin.users.platformQuota.save')!.trigger('click')
    await flushPromises()
    expect(apiMocks.updatePlatformQuotas).not.toHaveBeenCalled()
    expect(apiMocks.showError).toHaveBeenCalledWith('admin.users.platformQuota.invalidNumber')
    expect(w.emitted('success')).toBeUndefined()
    w.unmount()
  })

  it.each([['disabled', 0], ['unlimited', null]])('preserves the meaning of a limit selected as %j', async (input, expected) => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const w = await mountAndOpen()
    await w.get('[data-testid="platform-quota-table"]').findAll('select')[0].setValue(input)
    await w.findAll('button').find(b => b.text() === 'admin.users.platformQuota.save')!.trigger('click')
    await flushPromises()
    expect(apiMocks.updatePlatformQuotas).toHaveBeenCalledTimes(1)
    expect(apiMocks.updatePlatformQuotas.mock.calls[0][1][0].daily_limit_usd).toBe(expected)
    w.unmount()
    confirm.mockRestore()
  })

  it('挂载并 show=true 时调用 getPlatformQuotas', async () => {
    await mountAndOpen()
    expect(apiMocks.getPlatformQuotas).toHaveBeenCalledWith(99)
  })

  it('窗口配额明确展示归因、有效上限、剩余、官方和未归因', async () => {
    apiMocks.getUserAccountWindowQuotas.mockResolvedValueOnce({
      enabled: true,
      windows: [
        {
          account_id: 7,
          window_type: '5h',
          limit_percent: 23,
          used_percent: 12,
          remaining_percent: 18,
          donate_fraction: 0,
          effective_limit_percent: 30,
          pool_available_percent: 0,
          account_used_percent: 20,
          account_attributed_percent: 18,
          account_unattributed_percent: 2,
        },
      ],
    })

    const w = await mountAndOpen()
    const table = w.get('[data-testid="window-quota-table"]')

    expect(table.text()).toContain('admin.users.windowQuota.columns.attributed')
    expect(table.text()).toContain('admin.users.windowQuota.columns.effectiveLimit')
    expect(table.text()).toContain('admin.users.windowQuota.columns.remaining')
    expect(table.text()).toContain('admin.users.windowQuota.columns.officialAttribution')
    expect(table.text()).toContain('12%')
    expect(table.text()).toContain('30%')
    expect(table.text()).toContain('18%')
    expect(table.text()).toContain('admin.users.windowQuota.official 20%')
    expect(table.text()).toContain('admin.users.windowQuota.unattributed 2%')
  })

  it('共享池模式显示公共余额并保留原有基础限额', async () => {
    apiMocks.getUserAccountWindowQuotas.mockResolvedValueOnce({
      enabled: true,
      windows: [{
        account_id: 7, window_type: '7d', shared_pool_mode: true,
        limit_percent: 23, used_percent: 30, remaining_percent: 0,
        donate_fraction: 0, effective_limit_percent: 23, pool_available_percent: 0,
        account_used_percent: 80, ceiling_percent: 92,
        account_attributed_percent: 80, account_unattributed_percent: 0,
      }],
    })
    const w = await mountAndOpen()
    const table = w.get('[data-testid="window-quota-table"]')
    expect(w.text()).toContain('dashboard.accountWindowQuota.sharedPoolMode')
    expect(table.text()).toContain('dashboard.accountWindowQuota.personalLimitSuspended')
    expect(table.text()).toContain('30%')
    expect(table.text()).toContain('12%')
    expect((table.get('input').element as HTMLInputElement).value).toBe('23')
    w.unmount()
  })

  it('窗口配额无效数值显示破折号，真实 0 仍显示为 0', async () => {
    apiMocks.getUserAccountWindowQuotas.mockResolvedValueOnce({
      enabled: true,
      windows: [
        {
          account_id: 7,
          window_type: '5h',
          limit_percent: 23,
          used_percent: Number.NaN,
          remaining_percent: Number.POSITIVE_INFINITY,
          donate_fraction: 0,
          effective_limit_percent: Number.NEGATIVE_INFINITY,
          pool_available_percent: 0,
          account_used_percent: 0,
          account_attributed_percent: 0,
          account_unattributed_percent: 0,
        },
      ],
    })

    const w = await mountAndOpen()
    const table = w.get('[data-testid="window-quota-table"]')

    expect(table.text()).toContain('—')
    expect(table.text()).toContain('admin.users.windowQuota.official 0%')
    expect(table.text()).toContain('admin.users.windowQuota.unattributed 0%')
  })

  it('空数据渲染全平台（对齐后端 AllowedQuotaPlatforms）行', async () => {
    const w = await mountAndOpen()
    const html = w.html()
    for (const p of QUOTA_PLATFORMS) {
      expect(html).toContain(p)
    }
    const rows = w.get('[data-testid="platform-quota-table"]').findAll('tbody tr')
    expect(rows.map(row => row.find('td').text())).toEqual([
      'anthropic', 'openai', 'gemini', 'antigravity', 'grok',
      'kimi', 'zhipu', 'deepseek', 'minimax', 'opencode_go', 'typesafe', 'command_code', 'cline', 'ollama_cloud',
    ])
    for (const row of rows) {
      expect(row.findAll('select').map(select => select.element.value)).toEqual(['unlimited', 'unlimited', 'unlimited'])
      expect(row.findAll('input[type=number]')).toHaveLength(0)
    }
  })

  it.each(['kimi', 'zhipu', 'deepseek', 'minimax', 'opencode_go', 'typesafe', 'command_code', 'cline'] as const)(
    'saves edits to %s without erasing existing platform limits', async (platform) => {
      const existing: PlatformQuotaUpdateItem[] = [
        { platform: 'openai', daily_limit_usd: 10, weekly_limit_usd: 20, monthly_limit_usd: 100 },
        ...(['kimi', 'zhipu', 'deepseek', 'minimax', 'opencode_go', 'typesafe', 'command_code', 'cline'] as const).map(p => ({
          platform: p, daily_limit_usd: 0, weekly_limit_usd: null, monthly_limit_usd: 50,
        })),
      ]
      apiMocks.getPlatformQuotas.mockResolvedValueOnce({ platform_quotas: existing })
      const w = await mountAndOpen()
      expect((w.get(`[data-testid="${platform}-daily-state"]`).element as HTMLSelectElement).value).toBe('disabled')
      await w.get(`[data-testid="${platform}-weekly-state"]`).setValue('limited')
      await w.get(`[data-testid="${platform}-weekly-value"]`).setValue('12.5')
      await w.findAll('button').find(b => b.text() === 'admin.users.platformQuota.save')!.trigger('click')
      await flushPromises()
      const expected = existing.map(item => item.platform === platform
        ? { ...item, weekly_limit_usd: 12.5 }
        : item)
      expect(apiMocks.updatePlatformQuotas).toHaveBeenCalledTimes(1)
      expect(apiMocks.updatePlatformQuotas).toHaveBeenCalledWith(99, expect.arrayContaining(expected))
      expect(apiMocks.updatePlatformQuotas.mock.calls[0][1]).toHaveLength(QUOTA_PLATFORMS.length)
      expect(w.emitted('success')).toHaveLength(1)
      w.unmount()
    },
  )

  it('已有数据按 null / 0 / 正数正确呈现三态', async () => {
    apiMocks.getPlatformQuotas.mockResolvedValueOnce({
      platform_quotas: [
        { platform: 'anthropic', daily_limit_usd: 10, weekly_limit_usd: 0, monthly_limit_usd: null,
          daily_usage_usd: 3.2, weekly_usage_usd: 0, monthly_usage_usd: 0 },
      ],
    })
    const w = await mountAndOpen()
    const stateSelects = w.find('[data-testid="platform-quota-table"]').findAll('select')
    expect(stateSelects.length).toBe(QUOTA_PLATFORMS.length * 3)
    expect((w.get('[data-testid="anthropic-daily-state"]').element as HTMLSelectElement).value).toBe('limited')
    expect((w.get('[data-testid="anthropic-weekly-state"]').element as HTMLSelectElement).value).toBe('disabled')
    expect((w.get('[data-testid="anthropic-monthly-state"]').element as HTMLSelectElement).value).toBe('unlimited')
    expect((w.get('[data-testid="anthropic-daily-value"]').element as HTMLInputElement).value).toBe('10')
  })

  it('保存提交完整全平台 payload', async () => {
    apiMocks.getPlatformQuotas.mockResolvedValueOnce({
      platform_quotas: [
        { platform: 'openai', daily_limit_usd: null, weekly_limit_usd: 20, monthly_limit_usd: null,
          daily_usage_usd: 0, weekly_usage_usd: 0, monthly_usage_usd: 0 },
      ],
    })
    const w = await mountAndOpen()
    // 找到「保存」按钮（包含中文「保存」字样的按钮）
    const buttons = w.findAll('button')
    const saveBtn = buttons.find((b) => b.text() === 'admin.users.platformQuota.save')
    expect(saveBtn).toBeTruthy()
    await saveBtn!.trigger('click')
    await flushPromises()
    expect(apiMocks.updatePlatformQuotas).toHaveBeenCalledTimes(1)
    const [uid, payload] = apiMocks.updatePlatformQuotas.mock.calls[0]
    expect(uid).toBe(99)
    expect(payload).toHaveLength(QUOTA_PLATFORMS.length) // 全平台总是提交（整体替换语义）
    const openai = payload.find((p: any) => p.platform === 'openai')
    expect(openai.weekly_limit_usd).toBe(20)
    expect(apiMocks.getPlatformQuotas).toHaveBeenCalledTimes(2)
    expect(w.emitted('success')).toHaveLength(1)
    expect(w.emitted('close')).toBeUndefined()
    expect(w.find('[data-testid="platform-quota-save-success"]').exists()).toBe(true)
  })

  it('禁用态确认后按 0 保存，不与 null 混淆', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const w = await mountAndOpen()
    await w.get('[data-testid="openai-daily-state"]').setValue('disabled')
    const saveBtn = w.findAll('button').find((b) => b.text() === 'admin.users.platformQuota.save')
    await saveBtn!.trigger('click')
    await flushPromises()
    const payload = apiMocks.updatePlatformQuotas.mock.calls[0][1]
    const openai = payload.find((item: any) => item.platform === 'openai')
    expect(openai.daily_limit_usd).toBe(0)
    expect(openai.weekly_limit_usd).toBeNull()
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    confirmSpy.mockRestore()
  })

  it('有未保存变更时关闭需要确认，取消则保持打开', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const w = await mountAndOpen()
    await w.get('[data-testid="openai-daily-state"]').setValue('limited')
    w.findComponent({ name: 'BaseDialog' }).vm.$emit('close')
    await flushPromises()
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(w.emitted('close')).toBeUndefined()

    confirmSpy.mockReturnValue(true)
    w.findComponent({ name: 'BaseDialog' }).vm.$emit('close')
    await flushPromises()
    expect(w.emitted('close')).toHaveLength(1)
    confirmSpy.mockRestore()
  })

  it('禁用确认取消时恢复原状态', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const w = await mountAndOpen()
    await w.get('[data-testid="openai-daily-state"]').setValue('disabled')
    await flushPromises()
    expect((w.get('[data-testid="openai-daily-state"]').element as HTMLSelectElement).value).toBe('unlimited')
    confirmSpy.mockRestore()
  })

  it('预置 ollama_cloud 配额后不做修改直接保存，payload 仍包含该配额（整体替换不丢行）', async () => {
    apiMocks.getPlatformQuotas.mockResolvedValueOnce({
      platform_quotas: [
        { platform: 'ollama_cloud', daily_limit_usd: 3, weekly_limit_usd: 30, monthly_limit_usd: 300,
          daily_usage_usd: 0.5, weekly_usage_usd: 2, monthly_usage_usd: 10 },
      ],
    })
    const w = await mountAndOpen()
    const saveBtn = w.findAll('button').find((b) => b.text() === 'admin.users.platformQuota.save')
    await saveBtn!.trigger('click')
    await flushPromises()
    expect(apiMocks.updatePlatformQuotas).toHaveBeenCalledTimes(1)
    const [, payload] = apiMocks.updatePlatformQuotas.mock.calls[0]
    const ollama = payload.find((p: any) => p.platform === 'ollama_cloud')
    expect(ollama).toEqual({
      platform: 'ollama_cloud',
      daily_limit_usd: 3,
      weekly_limit_usd: 30,
      monthly_limit_usd: 300,
    })
  })

  it('kimi/zhipu/deepseek/minimax/opencode_go 预置配额保存后不丢', async () => {
    apiMocks.getPlatformQuotas.mockResolvedValueOnce({
      platform_quotas: (['kimi', 'zhipu', 'deepseek', 'minimax', 'opencode_go'] as const).map((platform, i) => ({
        platform,
        daily_limit_usd: i + 1,
        weekly_limit_usd: null,
        monthly_limit_usd: null,
        daily_usage_usd: 0,
        weekly_usage_usd: 0,
        monthly_usage_usd: 0,
      })),
    })
    const w = await mountAndOpen()
    const saveBtn = w.findAll('button').find((b) => b.text() === 'admin.users.platformQuota.save')
    await saveBtn!.trigger('click')
    await flushPromises()
    const [, payload] = apiMocks.updatePlatformQuotas.mock.calls[0]
    for (const platform of ['kimi', 'zhipu', 'deepseek', 'minimax', 'opencode_go']) {
      const row = payload.find((p: any) => p.platform === platform)
      expect(row).toBeDefined()
      expect(row.daily_limit_usd).not.toBeNull()
    }
  })

  it('响应中的未知平台 key 被保留并随保存提交', async () => {
    apiMocks.getPlatformQuotas.mockResolvedValueOnce({
      platform_quotas: [
        { platform: 'some_future_platform', daily_limit_usd: 7, weekly_limit_usd: null, monthly_limit_usd: 9,
          daily_usage_usd: 0, weekly_usage_usd: 0, monthly_usage_usd: 0 },
      ],
    })
    const w = await mountAndOpen()
    expect(w.html()).toContain('some_future_platform')
    const saveBtn = w.findAll('button').find((b) => b.text() === 'admin.users.platformQuota.save')
    await saveBtn!.trigger('click')
    await flushPromises()
    const [, payload] = apiMocks.updatePlatformQuotas.mock.calls[0]
    const row = payload.find((p: any) => p.platform === 'some_future_platform')
    expect(row).toEqual({
      platform: 'some_future_platform',
      daily_limit_usd: 7,
      weekly_limit_usd: null,
      monthly_limit_usd: 9,
    })
  })

  it('全部清空把所有 limit 置 null（确认通过）', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    apiMocks.getPlatformQuotas.mockResolvedValueOnce({
      platform_quotas: [
        { platform: 'anthropic', daily_limit_usd: 10, weekly_limit_usd: 50, monthly_limit_usd: 100,
          daily_usage_usd: 0, weekly_usage_usd: 0, monthly_usage_usd: 0 },
      ],
    })
    const w = await mountAndOpen()
    const buttons = w.findAll('button')
    const clearBtn = buttons.find((b) => b.text() === 'admin.users.platformQuota.clearAll')
    expect(clearBtn).toBeTruthy()
    await clearBtn!.trigger('click')
    await flushPromises()
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    const stateSelects = w.find('[data-testid="platform-quota-table"]').findAll('select')
    for (const select of stateSelects) {
      expect((select.element as HTMLSelectElement).value).toBe('unlimited')
    }
    confirmSpy.mockRestore()
  })

  it('全部清空 confirm 取消则保持原值', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    apiMocks.getPlatformQuotas.mockResolvedValueOnce({
      platform_quotas: [
        { platform: 'anthropic', daily_limit_usd: 10, weekly_limit_usd: 50, monthly_limit_usd: 100,
          daily_usage_usd: 0, weekly_usage_usd: 0, monthly_usage_usd: 0 },
      ],
    })
    const w = await mountAndOpen()
    const clearBtn = w.findAll('button').find((b) => b.text() === 'admin.users.platformQuota.clearAll')
    await clearBtn!.trigger('click')
    await flushPromises()
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    // anthropic daily 应保持“限额 10”
    expect((w.get('[data-testid="anthropic-daily-state"]').element as HTMLSelectElement).value).toBe('limited')
    expect((w.get('[data-testid="anthropic-daily-value"]').element as HTMLInputElement).value).toBe('10')
    confirmSpy.mockRestore()
  })

  // 只有已保存限额的平台在后端有配额记录，重置按钮才可用
  const anthropicConfigured = {
    platform_quotas: [
      {
        platform: 'anthropic',
        daily_limit_usd: 10,
        weekly_limit_usd: null,
        monthly_limit_usd: null,
        daily_usage_usd: 0,
        weekly_usage_usd: 0,
        monthly_usage_usd: 0,
      },
    ],
  }

  it('未配置限额的平台重置按钮禁用并提示不可用', async () => {
    const w = await mountAndOpen()
    const resetBtns = w.findAll('button').filter((b) => b.text() === '↻')
    expect(resetBtns.length).toBe(QUOTA_PLATFORMS.length * 3) // 全平台 × 3 窗口
    for (const b of resetBtns) {
      expect((b.element as HTMLButtonElement).disabled).toBe(true)
      expect(b.attributes('title')).toBe('admin.users.platformQuota.reset.unavailable')
    }
  })

  it('已保存限额的平台重置按钮可用，其余仍禁用', async () => {
    apiMocks.getPlatformQuotas.mockResolvedValue(anthropicConfigured)
    const w = await mountAndOpen()
    const resetBtns = w.findAll('button').filter((b) => b.text() === '↻')
    const enabled = resetBtns.filter((b) => !(b.element as HTMLButtonElement).disabled)
    expect(enabled.length).toBe(3) // anthropic 的 daily/weekly/monthly
    expect(enabled[0].attributes('title')).toBe('admin.users.platformQuota.reset.button')
  })

  it('重置按钮 confirm 取消则不调用 API', async () => {
    apiMocks.getPlatformQuotas.mockResolvedValue(anthropicConfigured)
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const w = await mountAndOpen()
    const resetBtns = w.findAll('button').filter((b) => b.text() === '↻')
    expect(resetBtns.length).toBeGreaterThan(0)
    await resetBtns[0].trigger('click')
    await flushPromises()
    expect(apiMocks.resetPlatformQuotaWindow).not.toHaveBeenCalled()
    confirmSpy.mockRestore()
  })

  it('重置按钮 confirm 确认则调用 API', async () => {
    apiMocks.getPlatformQuotas.mockResolvedValue(anthropicConfigured)
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const w = await mountAndOpen()
    const resetBtns = w.findAll('button').filter((b) => b.text() === '↻')
    await resetBtns[0].trigger('click') // 第一个是 anthropic.daily
    await flushPromises()
    expect(apiMocks.resetPlatformQuotaWindow).toHaveBeenCalledWith(99, 'anthropic', 'daily')
    confirmSpy.mockRestore()
  })

  describe('subscription warning banner', () => {
    it('displays subscription warning when user has active subscription', async () => {
      const w = mount(UserPlatformQuotaModal, {
        props: {
          show: true,
          user: makeUser({
            subscriptions: [
              {
                id: 1, user_id: 99, group_id: 1, status: 'active',
                starts_at: '2026-01-01T00:00:00Z', expires_at: null,
                daily_usage_usd: 0, weekly_usage_usd: 0, monthly_usage_usd: 0,
                daily_window_start: null, weekly_window_start: null, monthly_window_start: null,
                created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
              } as UserSubscription,
            ],
          }),
        },
      })
      await flushPromises()
      expect(w.html()).toContain('admin.users.platformQuota.subscriptionWarning')
    })

    it('hides subscription warning when user has only expired subscriptions', async () => {
      const w = mount(UserPlatformQuotaModal, {
        props: {
          show: true,
          user: makeUser({
            subscriptions: [
              {
                id: 2, user_id: 99, group_id: 1, status: 'expired',
                starts_at: '2025-01-01T00:00:00Z', expires_at: '2025-12-31T00:00:00Z',
                daily_usage_usd: 0, weekly_usage_usd: 0, monthly_usage_usd: 0,
                daily_window_start: null, weekly_window_start: null, monthly_window_start: null,
                created_at: '2025-01-01T00:00:00Z', updated_at: '2025-12-31T00:00:00Z',
              } as UserSubscription,
            ],
          }),
        },
      })
      await flushPromises()
      expect(w.html()).not.toContain('admin.users.platformQuota.subscriptionWarning')
    })

    it('hides subscription warning when subscriptions is empty array', async () => {
      const w = mount(UserPlatformQuotaModal, {
        props: {
          show: true,
          user: makeUser({ subscriptions: [] }),
        },
      })
      await flushPromises()
      expect(w.html()).not.toContain('admin.users.platformQuota.subscriptionWarning')
    })
  })
})
