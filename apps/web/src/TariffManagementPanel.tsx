import { useEffect, type FormEvent } from "react";
import type { HanSessionController, HanSessionState } from "./session-controller";
import { formatCalendarDay, formatRunTimestamp } from "./simulation-utils";
import {
  formatBasisPointsPercent,
  formatMicroliraAsTlPerKwh,
  isTariffValidForDay,
  todayTurkeyDateString,
} from "./tariff-utils";

interface TariffManagementPanelProps {
  controller: HanSessionController;
  state: HanSessionState;
  activeBillingTariffId: string | undefined;
  activeRunDay: string | undefined;
}

export function TariffManagementPanel({
  controller,
  state,
  activeBillingTariffId,
  activeRunDay,
}: TariffManagementPanelProps) {
  const {
    showTariffPanel,
    session,
    tariffs,
    loadingTariffs,
    creatingTariff,
    editingTariffList,
    confirmDeleteTariffId,
    deletingTariffId,
    calculatingBillTariffId,
    tariffDraft,
    tariffFieldErrors,
    tariffError,
    tariffStatusMessage,
    selectedRunId,
  } = state;

  const isBusy =
    creatingTariff || calculatingBillTariffId !== undefined || deletingTariffId !== undefined;

  useEffect(() => {
    if (!showTariffPanel || session?.role !== "admin") return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !isBusy) {
        controller.closeTariffPanel();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [showTariffPanel, session?.role, isBusy, controller]);

  if (!showTariffPanel || session?.role !== "admin") {
    return null;
  }

  async function handleCreateSubmit(event: FormEvent) {
    event.preventDefault();
    await controller.createTariff();
  }

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !isBusy) {
          controller.closeTariffPanel();
        }
      }}
    >
      <section
        id="tariff-management-panel"
        className="card tariff-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tariff-modal-title"
      >
        <div className="section-header-bar tariff-modal-header">
          <div>
            <span className="eyebrow-label">Yönetici Yetkisi · tariff:manage</span>
            <h2 id="tariff-modal-title">Tarife Yönetimi</h2>
            <p className="section-subtitle">
              Mevcut tarifeleri inceleyin, yeni üç zamanlı tarife oluşturun veya seçili çalıştırma
              için fatura hesaplayın.
            </p>
          </div>
          <button
            type="button"
            className="btn-secondary btn-compact"
            onClick={() => controller.closeTariffPanel()}
            disabled={isBusy}
          >
            Kapat
          </button>
        </div>

        {tariffError ? (
          <div role="alert" className="banner banner-error">
            <strong>Tarife işlemi tamamlanamadı:</strong> {tariffError}
          </div>
        ) : null}

        {tariffStatusMessage ? (
          <div role="status" className="banner banner-info">
            {tariffStatusMessage}
          </div>
        ) : null}

        <div className="tariff-panel-sections">
          <section className="tariff-subpanel" aria-labelledby="tariff-list-heading">
            <div className="section-header-bar">
              <div>
                <h3 id="tariff-list-heading">Mevcut tarifeler</h3>
                <p className="field-hint">
                  {editingTariffList
                    ? "Liste düzenleme modu açık. Kaldırmak istediğiniz tarifeyi seçip onaylayın; geçmiş fatura kayıtları korunur."
                    : "Kayıtlı tarife tanımları (TRY · TL/kWh). Yalnızca faturalandırma snapshot’ında doğrulanan tarife aktif olarak işaretlenir."}
                </p>
              </div>
              <div className="tariff-list-actions">
                <button
                  type="button"
                  className={editingTariffList ? "btn-compact" : "btn-secondary btn-compact"}
                  onClick={() => controller.toggleTariffEditMode()}
                  disabled={loadingTariffs || isBusy}
                  aria-pressed={editingTariffList}
                >
                  {editingTariffList ? "Düzenlemeyi Bitir" : "Listeyi Düzenle"}
                </button>
                <button
                  type="button"
                  className="btn-secondary btn-compact"
                  onClick={() => void controller.loadTariffs()}
                  disabled={loadingTariffs || isBusy}
                >
                  {loadingTariffs ? "Yükleniyor…" : "Listeyi yenile"}
                </button>
              </div>
            </div>

            {loadingTariffs && tariffs.length === 0 ? (
              <div className="empty-inline">Mevcut tarifeler API üzerinden yükleniyor…</div>
            ) : tariffs.length === 0 ? (
              <div className="empty-inline">Kayıtlı tarife bulunamadı.</div>
            ) : (
              <div className="tariff-list">
                {tariffs.map((item) => {
                  const isActiveBillTariff =
                    activeBillingTariffId !== undefined && item.id === activeBillingTariffId;
                  const validForSelectedRun = isTariffValidForDay(item, activeRunDay);
                  const isCalculatingThis = calculatingBillTariffId === item.id;
                  const isConfirmingDelete = confirmDeleteTariffId === item.id;
                  const isDeletingThis = deletingTariffId === item.id;

                  return (
                    <article
                      key={item.id}
                      className={
                        isActiveBillTariff ? "tariff-card tariff-card-active" : "tariff-card"
                      }
                    >
                      <div className="tariff-card-top">
                        <div>
                          <div className="tariff-card-title-row">
                            <strong className="tariff-card-name">{item.name}</strong>
                            {isActiveBillTariff ? (
                              <span className="status-chip brand">Aktif faturada</span>
                            ) : null}
                            {item.demonstration ? (
                              <span className="status-chip warning">Demonstrasyon</span>
                            ) : null}
                          </div>
                          <span className="tariff-card-id tabular">{item.id}</span>
                        </div>

                        {editingTariffList ? (
                          isConfirmingDelete ? (
                            <div className="tariff-confirm-actions">
                              <button
                                type="button"
                                className="btn-danger-outline btn-compact"
                                disabled={isBusy}
                                onClick={() => void controller.deleteTariff(item.id)}
                              >
                                {isDeletingThis ? "Kaldırılıyor…" : "Kaldırmayı onayla"}
                              </button>
                              <button
                                type="button"
                                className="btn-secondary btn-compact"
                                disabled={isBusy}
                                onClick={() => controller.cancelDeleteTariff()}
                              >
                                Vazgeç
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="btn-danger-outline btn-compact"
                              disabled={isBusy}
                              onClick={() => controller.requestDeleteTariff(item.id)}
                            >
                              {isDeletingThis ? "Kaldırılıyor…" : "Kaldır"}
                            </button>
                          )
                        ) : selectedRunId && !isActiveBillTariff ? (
                          <button
                            type="button"
                            className="btn-secondary btn-compact"
                            disabled={isBusy}
                            onClick={() => void controller.calculateRunBill(item.id)}
                          >
                            {isCalculatingThis ? "Hesaplanıyor…" : "Bu tarife ile fatura hesapla"}
                          </button>
                        ) : null}
                      </div>

                      <div className="tariff-price-grid">
                        <div className="tariff-price-cell gunduz">
                          <span className="tariff-price-label">Gündüz (T1)</span>
                          <strong className="tabular">
                            {formatMicroliraAsTlPerKwh(item.pricesMicroliraPerKWh.t1) ?? "—"} TL/kWh
                          </strong>
                        </div>
                        <div className="tariff-price-cell puant">
                          <span className="tariff-price-label">Puant (T2)</span>
                          <strong className="tabular">
                            {formatMicroliraAsTlPerKwh(item.pricesMicroliraPerKWh.t2) ?? "—"} TL/kWh
                          </strong>
                        </div>
                        <div className="tariff-price-cell gece">
                          <span className="tariff-price-label">Gece (T3)</span>
                          <strong className="tabular">
                            {formatMicroliraAsTlPerKwh(item.pricesMicroliraPerKWh.t3) ?? "—"} TL/kWh
                          </strong>
                        </div>
                        <div className="tariff-price-cell">
                          <span className="tariff-price-label">Dağıtım bedeli</span>
                          <strong className="tabular">
                            {formatMicroliraAsTlPerKwh(item.pricesMicroliraPerKWh.distribution) ??
                              "—"}{" "}
                            TL/kWh
                          </strong>
                        </div>
                      </div>

                      <div className="tariff-meta-row tabular">
                        <span>
                          <strong>Geçerlilik başlangıcı:</strong>{" "}
                          {formatRunTimestamp(item.validFrom, "+03:00") ?? item.validFrom}
                        </span>
                        <span>
                          <strong>Geçerlilik bitişi:</strong>{" "}
                          {item.validUntil
                            ? (formatRunTimestamp(item.validUntil, "+03:00") ?? item.validUntil)
                            : "Açık uçlu (bitiş yok)"}
                        </span>
                        {item.taxes.length > 0 ? (
                          <span>
                            <strong>Vergiler:</strong>{" "}
                            {item.taxes
                              .map(
                                (tax) =>
                                  `${tax.code} (${formatBasisPointsPercent(tax.rateBasisPoints)})`,
                              )
                              .join(", ")}
                          </span>
                        ) : null}
                      </div>

                      {selectedRunId && validForSelectedRun === false && !isActiveBillTariff ? (
                        <p className="tariff-validity-note">
                          Not: Seçili çalıştırma günü (
                          {activeRunDay ? formatCalendarDay(activeRunDay) : "—"}) bu tarifenin
                          geçerlilik aralığı dışında.
                        </p>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          <section className="tariff-subpanel" aria-labelledby="tariff-create-heading">
            <div>
              <h3 id="tariff-create-heading">Yeni tarife oluştur</h3>
              <p className="field-hint">
                Yeni tarife kataloğa eklenir; önceki fatura kayıtlarını veya geçmiş çalıştırmaları
                otomatik olarak yeniden fiyatlandırmaz.
              </p>
            </div>

            <form
              onSubmit={(event) => void handleCreateSubmit(event)}
              className="tariff-form"
              noValidate
            >
              <div className="tariff-field">
                <label htmlFor="tariff-name">Tarife adı *</label>
                <input
                  id="tariff-name"
                  type="text"
                  maxLength={128}
                  placeholder="Örn. 2026 Kış Üç Zamanlı Tarife"
                  value={tariffDraft.name}
                  onChange={(event) => controller.updateTariffDraft({ name: event.target.value })}
                  disabled={creatingTariff}
                  aria-invalid={tariffFieldErrors.name ? true : undefined}
                  aria-describedby={tariffFieldErrors.name ? "tariff-name-error" : undefined}
                  required
                />
                {tariffFieldErrors.name ? (
                  <span id="tariff-name-error" className="field-error">
                    {tariffFieldErrors.name}
                  </span>
                ) : null}
              </div>

              <div className="tariff-form-grid">
                <div className="tariff-field">
                  <label htmlFor="tariff-t1">Gündüz — T1 (TL/kWh) *</label>
                  <input
                    id="tariff-t1"
                    type="text"
                    inputMode="decimal"
                    placeholder="Örn. 2,50"
                    value={tariffDraft.t1TlPerKwh}
                    onChange={(event) =>
                      controller.updateTariffDraft({ t1TlPerKwh: event.target.value })
                    }
                    disabled={creatingTariff}
                    aria-invalid={tariffFieldErrors.t1TlPerKwh ? true : undefined}
                    aria-describedby={tariffFieldErrors.t1TlPerKwh ? "tariff-t1-error" : undefined}
                    required
                  />
                  {tariffFieldErrors.t1TlPerKwh ? (
                    <span id="tariff-t1-error" className="field-error">
                      {tariffFieldErrors.t1TlPerKwh}
                    </span>
                  ) : null}
                </div>

                <div className="tariff-field">
                  <label htmlFor="tariff-t2">Puant — T2 (TL/kWh) *</label>
                  <input
                    id="tariff-t2"
                    type="text"
                    inputMode="decimal"
                    placeholder="Örn. 3,50"
                    value={tariffDraft.t2TlPerKwh}
                    onChange={(event) =>
                      controller.updateTariffDraft({ t2TlPerKwh: event.target.value })
                    }
                    disabled={creatingTariff}
                    aria-invalid={tariffFieldErrors.t2TlPerKwh ? true : undefined}
                    aria-describedby={tariffFieldErrors.t2TlPerKwh ? "tariff-t2-error" : undefined}
                    required
                  />
                  {tariffFieldErrors.t2TlPerKwh ? (
                    <span id="tariff-t2-error" className="field-error">
                      {tariffFieldErrors.t2TlPerKwh}
                    </span>
                  ) : null}
                </div>

                <div className="tariff-field">
                  <label htmlFor="tariff-t3">Gece — T3 (TL/kWh) *</label>
                  <input
                    id="tariff-t3"
                    type="text"
                    inputMode="decimal"
                    placeholder="Örn. 1,75"
                    value={tariffDraft.t3TlPerKwh}
                    onChange={(event) =>
                      controller.updateTariffDraft({ t3TlPerKwh: event.target.value })
                    }
                    disabled={creatingTariff}
                    aria-invalid={tariffFieldErrors.t3TlPerKwh ? true : undefined}
                    aria-describedby={tariffFieldErrors.t3TlPerKwh ? "tariff-t3-error" : undefined}
                    required
                  />
                  {tariffFieldErrors.t3TlPerKwh ? (
                    <span id="tariff-t3-error" className="field-error">
                      {tariffFieldErrors.t3TlPerKwh}
                    </span>
                  ) : null}
                </div>

                <div className="tariff-field">
                  <label htmlFor="tariff-distribution">Dağıtım bedeli (TL/kWh) *</label>
                  <input
                    id="tariff-distribution"
                    type="text"
                    inputMode="decimal"
                    placeholder="Örn. 1,00"
                    value={tariffDraft.distributionTlPerKwh}
                    onChange={(event) =>
                      controller.updateTariffDraft({ distributionTlPerKwh: event.target.value })
                    }
                    disabled={creatingTariff}
                    aria-invalid={tariffFieldErrors.distributionTlPerKwh ? true : undefined}
                    aria-describedby={
                      tariffFieldErrors.distributionTlPerKwh
                        ? "tariff-distribution-error"
                        : undefined
                    }
                    required
                  />
                  {tariffFieldErrors.distributionTlPerKwh ? (
                    <span id="tariff-distribution-error" className="field-error">
                      {tariffFieldErrors.distributionTlPerKwh}
                    </span>
                  ) : null}
                </div>

                <div className="tariff-field">
                  <label htmlFor="tariff-valid-from">Geçerlilik başlangıcı (+03:00) *</label>
                  <input
                    id="tariff-valid-from"
                    type="text"
                    placeholder={`YYYY-AA-GG (en erken ${todayTurkeyDateString()})`}
                    value={tariffDraft.validFrom}
                    onChange={(event) =>
                      controller.updateTariffDraft({ validFrom: event.target.value })
                    }
                    disabled={creatingTariff}
                    aria-invalid={tariffFieldErrors.validFrom ? true : undefined}
                    aria-describedby={
                      tariffFieldErrors.validFrom
                        ? "tariff-valid-from-error"
                        : "tariff-valid-from-hint"
                    }
                    required
                  />
                  <span id="tariff-valid-from-hint" className="field-hint">
                    Bugün ({todayTurkeyDateString()}) veya gelecekteki bir tarih olmalıdır.
                  </span>
                  {tariffFieldErrors.validFrom ? (
                    <span id="tariff-valid-from-error" className="field-error">
                      {tariffFieldErrors.validFrom}
                    </span>
                  ) : null}
                </div>

                <div className="tariff-field">
                  <label htmlFor="tariff-valid-until">
                    Geçerlilik bitişi (+03:00, isteğe bağlı)
                  </label>
                  <input
                    id="tariff-valid-until"
                    type="text"
                    placeholder="YYYY-AA-GG (boş bırakılabilir)"
                    value={tariffDraft.validUntil}
                    onChange={(event) =>
                      controller.updateTariffDraft({ validUntil: event.target.value })
                    }
                    disabled={creatingTariff}
                    aria-invalid={tariffFieldErrors.validUntil ? true : undefined}
                    aria-describedby={
                      tariffFieldErrors.validUntil ? "tariff-valid-until-error" : undefined
                    }
                  />
                  {tariffFieldErrors.validUntil ? (
                    <span id="tariff-valid-until-error" className="field-error">
                      {tariffFieldErrors.validUntil}
                    </span>
                  ) : null}
                </div>
              </div>

              <label className="checkbox-inline">
                <input
                  type="checkbox"
                  checked={tariffDraft.demonstration}
                  onChange={(event) =>
                    controller.updateTariffDraft({ demonstration: event.target.checked })
                  }
                  disabled={creatingTariff}
                />
                Demonstrasyon tarifesi (yerel simülasyon/test fiyatı)
              </label>

              <div className="tariff-taxes-box">
                <div className="section-header-bar">
                  <span className="tariff-taxes-title">Vergi kalemleri (isteğe bağlı)</span>
                  <button
                    type="button"
                    className="btn-secondary btn-compact"
                    onClick={() => controller.addTariffTaxRow()}
                    disabled={creatingTariff || tariffDraft.taxes.length >= 10}
                  >
                    Vergi ekle
                  </button>
                </div>

                {tariffFieldErrors.taxes ? (
                  <span className="field-error">{tariffFieldErrors.taxes}</span>
                ) : null}

                {tariffDraft.taxes.map((taxRow, index) => {
                  const rowError = tariffFieldErrors.taxRows?.[index];
                  return (
                    <div key={index} className="tariff-tax-row">
                      <div className="tariff-field">
                        <label htmlFor={`tariff-tax-code-${index}`}>Vergi kodu</label>
                        <input
                          id={`tariff-tax-code-${index}`}
                          type="text"
                          maxLength={32}
                          placeholder="Örn. KDV"
                          value={taxRow.code}
                          onChange={(event) =>
                            controller.updateTariffTaxRow(index, { code: event.target.value })
                          }
                          disabled={creatingTariff}
                        />
                        {rowError?.code ? (
                          <span className="field-error">{rowError.code}</span>
                        ) : null}
                      </div>
                      <div className="tariff-field">
                        <label htmlFor={`tariff-tax-rate-${index}`}>Oran (%)</label>
                        <input
                          id={`tariff-tax-rate-${index}`}
                          type="text"
                          inputMode="decimal"
                          placeholder="Örn. 20"
                          value={taxRow.ratePercent}
                          onChange={(event) =>
                            controller.updateTariffTaxRow(index, {
                              ratePercent: event.target.value,
                            })
                          }
                          disabled={creatingTariff}
                        />
                        {rowError?.ratePercent ? (
                          <span className="field-error">{rowError.ratePercent}</span>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        className="btn-danger-outline btn-compact"
                        onClick={() => controller.removeTariffTaxRow(index)}
                        disabled={creatingTariff}
                      >
                        Kaldır
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="tariff-form-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => controller.resetTariffDraft()}
                  disabled={creatingTariff}
                >
                  Formu temizle
                </button>
                <button
                  type="submit"
                  disabled={creatingTariff || calculatingBillTariffId !== undefined}
                >
                  {creatingTariff ? "Tarife kaydediliyor…" : "Tarifeyi kaydet"}
                </button>
              </div>
            </form>
          </section>
        </div>
      </section>
    </div>
  );
}
