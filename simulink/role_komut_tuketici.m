function sonuclar = role_komut_tuketici(varargin)
%ROLE_KOMUT_TUKETICI  Akıllı Sayaç yazılım röle komutlarını tüketir ve koruma kararı üretir.
% Konum: Akilli_Sayac/simulink/role_komut_tuketici.m
%
% Kullanım:
%   role_komut_tuketici()
%   role_komut_tuketici('komut_dizini', '...', 'yanit_dizini', '...')
%   role_komut_tuketici('hmac_anahtari', '<64-hex>')
%
% Protokol özellikleri (docs/SIMULINK_RELAY_PROTOCOL.md):
%   - Komut dosyaları: komutlar/*.json (.tmp.* önekli geçici dosyalar okunmaz)
%   - Sayaç kontrolü: meterId == 'SIM-0001'
%   - Süre kontrolü: createdAt <= şimdi < expiresAt (ISO 8601 UTC / offset)
%   - Tekillik: her commandId en fazla bir kez işlenir (islenen_komutlar.txt)
%   - Model yürütme: Akilli_Sayac.slx (Kesme_Testi rk_t/rk_u + Baglan_Istegi baglan_t/baglan_u)
%   - Fail-closed karar: komut, role, durum, olay ve red_maske sinyalleri modelden
%     doğrulanmadan, red_maske 0..15 sonlu tamsayı ve 0 olmadan 'applied' imzalanmaz.
%   - Atomik yazma: yanıtlar UTF-8 geçici dosyaya yazılıp rename edilir.

p = inputParser;
p.FunctionName = 'role_komut_tuketici';
kok = fileparts(mfilename('fullpath'));
varsayilanKomutDir = fullfile(kok, 'role_komutlari', 'komutlar');
varsayilanYanitDir = fullfile(kok, 'role_komutlari', 'yanitlar');
varsayilanDurum    = fullfile(kok, 'role_komutlari', 'role_durumu.json');
varsayilanLedger   = fullfile(kok, 'role_komutlari', 'islenen_komutlar.txt');

addParameter(p, 'komut_dizini', varsayilanKomutDir);
addParameter(p, 'yanit_dizini', varsayilanYanitDir);
addParameter(p, 'durum_dosyasi', varsayilanDurum);
addParameter(p, 'ledger_dosyasi', varsayilanLedger);
addParameter(p, 'hmac_anahtari', '');
addParameter(p, 'senaryo', [], @(x) isempty(x) || isstruct(x));
addParameter(p, 'simdi', NaT('TimeZone', 'UTC'), @isdatetime);
addParameter(p, 'model', 'Akilli_Sayac', @(x) ischar(x) || isstring(x));
addParameter(p, 'test_kayitDisi', {}, @iscell);
addParameter(p, 'test_maskeBoz', false, @(x) islogical(x) || isnumeric(x));
parse(p, varargin{:});

komutDir   = char(p.Results.komut_dizini);
yanitDir   = char(p.Results.yanit_dizini);
durumFile  = char(p.Results.durum_dosyasi);
ledgerFile = char(p.Results.ledger_dosyasi);
hmacKeyHex = char(p.Results.hmac_anahtari);
senaryoOpt = p.Results.senaryo;
simdiOpt   = p.Results.simdi;
mdl        = char(p.Results.model);
kayitDisi  = p.Results.test_kayitDisi;
maskeBoz   = logical(p.Results.test_maskeBoz);

if isempty(hmacKeyHex)
    envKey = getenv('AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX');
    if ~isempty(envKey)
        hmacKeyHex = envKey;
    end
end

if isempty(senaryoOpt)
    if evalin('base', 'exist(''test_senaryo'', ''var'')')
        senaryoOpt = evalin('base', 'test_senaryo');
    else
        senaryoOpt = struct();
    end
end

if ~exist(komutDir, 'dir'), mkdir(komutDir); end
if ~exist(yanitDir, 'dir'), mkdir(yanitDir); end

% Mevcut model durumunu yükle (varsayılan: röle kapalı/enerji var, normal)
durum = struct('relayState', 'energized', ...
               'gridState', 'available', ...
               'overloadActive', false, ...
               'voltageV', 230, ...
               'estimatedLoadW', 150, ...
               'cooldownRemainingS', 0);
if exist(durumFile, 'file')
    try
        icerik = fileread(durumFile);
        if ~isempty(strtrim(icerik))
            yuklenen = jsondecode(icerik);
            alanlar = fieldnames(yuklenen);
            for i = 1:numel(alanlar)
                durum.(alanlar{i}) = yuklenen.(alanlar{i});
            end
        end
    catch
    end
end

% Daha önce işlenmiş komut ID'lerini oku
islenenler = {};
if exist(ledgerFile, 'file')
    try
        satirlar = splitlines(fileread(ledgerFile));
        for i = 1:numel(satirlar)
            s = strtrim(satirlar{i});
            if ~isempty(s), islenenler{end+1} = s; end %#ok<AGROW>
        end
    catch
    end
end

% Komut dosyalarını tara (.tmp.* ve tmp* atlanır)
dosyalar = dir(fullfile(komutDir, '*.json'));
if ~isempty(dosyalar)
    [~, sira] = sort({dosyalar.name});
    dosyalar = dosyalar(sira);
end
sonuclar = {};

for idx = 1:numel(dosyalar)
    dosyaAdi = dosyalar(idx).name;
    if startsWith(dosyaAdi, '.') || startsWith(dosyaAdi, 'tmp')
        continue;
    end
    tamYol = fullfile(komutDir, dosyaAdi);

    try
        raw = fileread(tamYol);
        cmd = jsondecode(raw);
    catch
        % Bozuk / eksik JSON dosyasında röle durumu değiştirilmez
        continue;
    end

    if ~isstruct(cmd) || ~isfield(cmd, 'commandId') || ~isfield(cmd, 'requestedRelayState')
        continue;
    end
    if ~uuidMu(cmd.commandId)
        continue;
    end

    cid = lower(char(cmd.commandId));
    if isnat(simdiOpt)
        simdiUtc = datetime('now', 'TimeZone', 'UTC');
    else
        simdiUtc = simdiOpt;
        if isempty(simdiUtc.TimeZone), simdiUtc.TimeZone = 'UTC'; end
    end
    simdiYerel = simdiUtc;
    simdiYerel.TimeZone = '+03:00';
    simdiStr = char(datetime(simdiYerel, 'Format', 'yyyy-MM-dd''T''HH:mm:ssXXX'));

    actorId = 'operator-1';
    if isfield(cmd, 'actorId') && ~isempty(cmd.actorId)
        actorId = char(cmd.actorId);
    end
    createAt = '';
    if isfield(cmd, 'createdAt') && ~isempty(cmd.createdAt)
        createAt = char(cmd.createdAt);
    end
    expAt = '';
    if isfield(cmd, 'expiresAt') && ~isempty(cmd.expiresAt)
        expAt = char(cmd.expiresAt);
    end
    reqState = char(cmd.requestedRelayState);
    mid = 'SIM-0001';
    if isfield(cmd, 'meterId') && ~isempty(cmd.meterId)
        mid = char(cmd.meterId);
    end

    % 1. Tekillik kontrolü (Duplicate)
    if ismember(cid, islenenler)
        yanit = olusturYanit(cid, mid, simdiStr, 'duplicate', durum.relayState, ...
            'DUPLICATE_COMMAND', 'Komut daha önce işlendi; röle tekrar çalıştırılmadı', ...
            reqState, actorId, expAt, hmacKeyHex);
        atomikYaz(yanitDir, cid, yanit);
        continue;
    end

    % 2. Sayaç kimliği ve temel şema kontrolü
    if isfield(cmd, 'id') && ~strcmpi(char(cmd.id), cid)
        yanit = olusturYanit(cid, mid, simdiStr, 'rejected', durum.relayState, ...
            'UNAUTHORIZED', 'Komut id ve commandId uyuşmuyor; işlem yapılmadı', ...
            reqState, actorId, expAt, '');
        atomikYaz(yanitDir, cid, yanit);
        islenenler{end+1} = cid; %#ok<AGROW>
        ledgerEkle(ledgerFile, cid);
        sonuclar{end+1} = yanit; %#ok<AGROW>
        continue;
    end

    if ~strcmp(mid, 'SIM-0001')
        yanit = olusturYanit(cid, mid, simdiStr, 'rejected', durum.relayState, ...
            'METER_MISMATCH', 'Sayaç kimliği uyuşmuyor; beklenen SIM-0001', ...
            reqState, actorId, expAt, hmacKeyHex);
        atomikYaz(yanitDir, cid, yanit);
        islenenler{end+1} = cid; %#ok<AGROW>
        ledgerEkle(ledgerFile, cid);
        sonuclar{end+1} = yanit; %#ok<AGROW>
        continue;
    end

    if ~any(strcmp(reqState, {'energized', 'deenergized'}))
        yanit = olusturYanit(cid, mid, simdiStr, 'rejected', durum.relayState, ...
            'UNAUTHORIZED', 'Geçersiz requestedRelayState; işlem yapılmadı', ...
            'deenergized', actorId, expAt, '');
        atomikYaz(yanitDir, cid, yanit);
        islenenler{end+1} = cid; %#ok<AGROW>
        ledgerEkle(ledgerFile, cid);
        sonuclar{end+1} = yanit; %#ok<AGROW>
        continue;
    end

    [olusturmaUtc, olusturmaYerel, okCreate] = zamanCoz(createAt);
    [bitisUtc, ~, okExp] = zamanCoz(expAt);
    if ~okCreate || ~okExp || bitisUtc <= olusturmaUtc
        yanit = olusturYanit(cid, mid, simdiStr, 'rejected', durum.relayState, ...
            'UNAUTHORIZED', 'Komut zaman damgaları geçersiz; işlem yapılmadı', ...
            reqState, actorId, expAt, '');
        atomikYaz(yanitDir, cid, yanit);
        islenenler{end+1} = cid; %#ok<AGROW>
        ledgerEkle(ledgerFile, cid);
        sonuclar{end+1} = yanit; %#ok<AGROW>
        continue;
    end

    % 2b. Zaman sırası kontrolü (createdAt <= simdi)
    if simdiUtc < olusturmaUtc
        yanit = olusturYanit(cid, mid, simdiStr, 'rejected', durum.relayState, ...
            'UNAUTHORIZED', 'Komut oluşturma zamanı gelecek bir tarihe ait; işlem yapılmadı', ...
            reqState, actorId, expAt, '');
        atomikYaz(yanitDir, cid, yanit);
        islenenler{end+1} = cid; %#ok<AGROW>
        ledgerEkle(ledgerFile, cid);
        sonuclar{end+1} = yanit; %#ok<AGROW>
        continue;
    end

    % 3. Süre aşımı kontrolü (Expiry)
    if simdiUtc >= bitisUtc
        yanit = olusturYanit(cid, mid, simdiStr, 'rejected', durum.relayState, ...
            'EXPIRED_COMMAND', 'Komut süresi doldu; işlem yapılmadı', ...
            reqState, actorId, expAt, hmacKeyHex);
        atomikYaz(yanitDir, cid, yanit);
        islenenler{end+1} = cid; %#ok<AGROW>
        ledgerEkle(ledgerFile, cid);
        sonuclar{end+1} = yanit; %#ok<AGROW>
        continue;
    end

    % Simülasyon günü saat aralığı (00:06 - 23:54)
    tk = hour(olusturmaYerel) + minute(olusturmaYerel)/60 + second(olusturmaYerel)/3600;
    if tk < 0.1 || tk > 23.9
        yanit = olusturYanit(cid, mid, simdiStr, 'rejected', 'unknown', ...
            'MODEL_EXECUTION_UNAVAILABLE', 'Komut saati simülasyon günü dışında (00:06-23:54); yetkili onay üretilemez', ...
            reqState, actorId, expAt, '');
        atomikYaz(yanitDir, cid, yanit);
        islenenler{end+1} = cid; %#ok<AGROW>
        ledgerEkle(ledgerFile, cid);
        sonuclar{end+1} = yanit; %#ok<AGROW>
        continue;
    end

    % 4. Model Yürütme ve Koruma Mantığı (Akilli_Sayac.slx)
    % İstenen komut Lookup tablosu (Kesme_Testi: rk_t/rk_u -> Role_Komut) ve
    % energized için Baglan_Istegi (baglan_t/baglan_u) ile gerçek modele enjekte edilir.
    istenen = reqState;
    hedef = double(strcmp(istenen, 'energized'));
    dk = 1/60;
    tStop = min(24, tk + 0.25);
    tGoz  = tk + 2*dk;

    modelCalisti = false;
    modelGozlemRole = NaN;
    modelRedMaske = NaN;
    modelRedKod = '';
    modelRedNeden = '';

    simMevcut = exist('sim', 'builtin') == 5 || exist('sim', 'file') == 2;
    mdlMevcut = exist(fullfile(kok, [mdl '.slx']), 'file') == 2 || exist(mdl, 'file') == 4;

    if simMevcut && mdlMevcut
        eskiDizin = cd(kok);
        geriDon = onCleanup(@() cd(eskiDizin)); %#ok<NASGU>
        tsVardi = evalin('base', 'exist(''test_senaryo'', ''var'')');
        if tsVardi, tsEski = evalin('base', 'test_senaryo'); end
        acikti = false;

        try
            acikti = bdIsLoaded(mdl);
            if acikti && strcmp(get_param(mdl, 'Dirty'), 'on')
                error('Model açık ve kaydedilmemiş değişiklik var');
            end
            load_system(mdl);

            kesmeBlok  = [mdl '/Kesme_Testi'];
            baglanBlok = [mdl '/Baglan_Istegi'];
            korumaBlok = [mdl '/Koruma_Mantigi'];

            if getSimulinkBlockHandle(kesmeBlok) ~= -1 && ...
               getSimulinkBlockHandle(baglanBlok) ~= -1 && ...
               getSimulinkBlockHandle(korumaBlok) ~= -1

                sen = senaryoOpt;
                [rt, ru] = temelKomut(sen, durum.relayState);
                once = rt < tk;
                sen.rk_t = [rt(once), tk, 25];
                sen.rk_u = [ru(once), hedef, hedef];
                if hedef == 1
                    [bt, bu] = temelBaglan(sen);
                    [sen.baglan_t, sen.baglan_u] = darbeEkle(bt, bu, tk, tk + dk);
                end

                kayit = { 'Kesme_Testi',    1, 'komut';
                          'Koruma_Mantigi', 1, 'role';
                          'Koruma_Mantigi', 2, 'durum';
                          'Koruma_Mantigi', 4, 'olay';
                          'Koruma_Mantigi', 5, 'red_maske' };
                tumAdlar = kayit(:,3)';
                kayit(ismember(kayit(:,3), kayitDisi), :) = [];

                eskiModelLog = get_param(mdl, 'SignalLogging');
                set_param(mdl, 'SignalLogging', 'on', 'SignalLoggingName', 'logsout');
                try, eskiPace = get_param(mdl, 'EnablePacing'); set_param(mdl, 'EnablePacing', 'off'); catch, eskiPace = ''; end

                eskiPortlar = cell(size(kayit,1), 4);
                for k = 1:size(kayit,1)
                    ph = get_param([mdl '/' kayit{k,1}], 'PortHandles');
                    prt = ph.Outport(kayit{k,2});
                    eskiPortlar(k,:) = {prt, get_param(prt, 'DataLogging'), get_param(prt, 'DataLoggingNameMode'), get_param(prt, 'DataLoggingName')};
                    set_param(prt, 'DataLogging', 'on', 'DataLoggingNameMode', 'Custom', 'DataLoggingName', kayit{k,3});
                end

                assignin('base', 'test_senaryo', sen);
                simOut = sim(mdl, 'ReturnWorkspaceOutputs', 'on', 'StopTime', sprintf('%.6f', tStop));

                % Çıktı gözlemi (fail-closed): 5 sinyalin tümü zorunludur
                if ~isempty(simOut) && (isfield(simOut, 'logsout') || isprop(simOut, 'logsout')) && ~isempty(simOut.logsout)
                    logs = simOut.logsout;
                    S = struct();
                    eksik = {};
                    for ad = tumAdlar
                        try
                            el = sinyalAl(logs, ad{1});
                            t = el.Values.Time(:);
                            x = double(squeeze(el.Values.Data));
                            x = x(:);
                            if isempty(t) || isempty(x), error('bos'); end
                            S.(ad{1}) = struct('t', t, 'x', x);
                        catch
                            eksik{end+1} = ad{1}; %#ok<AGROW>
                        end
                    end

                    if isempty(eksik)
                        if maskeBoz
                            S.red_maske.x(:) = NaN;
                        end
                        komutVal = degerAn(S.komut, tGoz);
                        roleVal  = degerAn(S.role,  tGoz);
                        durumVal = degerAn(S.durum, tGoz);
                        pen = S.red_maske.x(S.red_maske.t >= tk - 1e-9 & S.red_maske.t <= tk + dk);

                        maskeGecerli = ~isempty(pen) && all(isfinite(pen)) && all(pen >= 0 & pen <= 15 & pen == round(pen));
                        sinyallerGecerli = ~isnan(komutVal) && ~isnan(roleVal) && ~isnan(durumVal);
                        komutUlasi = sinyallerGecerli && (round(komutVal) == hedef);

                        if maskeGecerli && sinyallerGecerli && komutUlasi
                            modelGozlemRole = round(roleVal);
                            modelRedMaske = max(pen);
                            modelCalisti = true;
                            if modelRedMaske > 0
                                if bitand(modelRedMaske, 8) > 0
                                    modelRedKod = 'GRID_UNAVAILABLE';
                                else
                                    modelRedKod = 'OVERLOAD_ACTIVE';
                                end
                                modelRedNeden = sprintf('Simulink koruma mantığı red maskesi (%d): %s', modelRedMaske, redYaz(modelRedMaske));
                            end
                        end
                    end
                end

                % Model parametrelerini eski haline getir (kalıcı kirlilik bırakma)
                try
                    for k = size(kayit,1):-1:1
                        set_param(eskiPortlar{k,1}, 'DataLogging', eskiPortlar{k,2}, ...
                            'DataLoggingNameMode', eskiPortlar{k,3}, 'DataLoggingName', eskiPortlar{k,4});
                    end
                    set_param(mdl, 'SignalLogging', eskiModelLog);
                    if ~isempty(eskiPace), set_param(mdl, 'EnablePacing', eskiPace); end
                catch
                end
            end

            if acikti
                set_param(mdl, 'Dirty', 'off');
            else
                close_system(mdl, 0);
            end
            asv = [fullfile(kok, mdl) '.slx.autosave'];
            if exist(asv, 'file'), delete(asv); end
        catch
            modelCalisti = false;
            try
                if ~acikti && bdIsLoaded(mdl), close_system(mdl, 0); end
            catch
            end
        end

        if tsVardi
            assignin('base', 'test_senaryo', tsEski);
        else
            evalin('base', 'clear test_senaryo');
        end
    end

    if modelCalisti
        % Model çalıştı, 5 sinyal gözlendi, komut enjekte edildi ve red_maske doğrulandı
        gozlenenDurum = secim(modelGozlemRole > 0.5, 'energized', 'deenergized');
        if modelRedMaske > 0
            durum.relayState = gozlenenDurum;
            if isempty(modelRedKod), modelRedKod = 'OVERLOAD_ACTIVE'; end
            if isempty(modelRedNeden), modelRedNeden = 'Simulink koruma mantığı yeniden bağlanmayı reddetti'; end
            yanit = olusturYanit(cid, mid, simdiStr, 'rejected', durum.relayState, ...
                modelRedKod, modelRedNeden, reqState, actorId, expAt, hmacKeyHex);
        elseif modelGozlemRole == 1 && strcmp(istenen, 'energized')
            durum.relayState = 'energized';
            yanit = olusturYanit(cid, mid, simdiStr, 'applied', durum.relayState, ...
                'APPLIED', 'Simulink Akilli_Sayac.slx modeli çalıştırıldı ve röle kapatıldı (enerji verildi)', ...
                reqState, actorId, expAt, hmacKeyHex);
        elseif modelGozlemRole == 0 && strcmp(istenen, 'deenergized')
            durum.relayState = 'deenergized';
            yanit = olusturYanit(cid, mid, simdiStr, 'applied', durum.relayState, ...
                'APPLIED', 'Simulink Akilli_Sayac.slx modeli çalıştırıldı ve röle açıldı (enerji kesildi)', ...
                reqState, actorId, expAt, hmacKeyHex);
        else
            durum.relayState = gozlenenDurum;
            if isempty(modelRedKod), modelRedKod = 'OVERLOAD_ACTIVE'; end
            if isempty(modelRedNeden), modelRedNeden = 'Simulink modeli koruma mantığı röleyi istenen duruma geçirmedi'; end
            yanit = olusturYanit(cid, mid, simdiStr, 'rejected', durum.relayState, ...
                modelRedKod, modelRedNeden, reqState, actorId, expAt, hmacKeyHex);
        end
    else
        % Model çalıştırılamadı veya koruma/komut sinyalleri doğrulanamadı (fail-closed)
        % Yetkili applied yanıtı ÜRETİLEMEZ; imzasız red yanıtı verilir
        yanit = olusturYanit(cid, mid, simdiStr, 'rejected', 'unknown', ...
            'MODEL_EXECUTION_UNAVAILABLE', 'Simulink Akilli_Sayac.slx sinyalleri doğrulanamadı; yetkili onay üretilemez', ...
            reqState, actorId, expAt, '');
    end

    atomikYaz(yanitDir, cid, yanit);
    islenenler{end+1} = cid; %#ok<AGROW>
    ledgerEkle(ledgerFile, cid);
    sonuclar{end+1} = yanit; %#ok<AGROW>
end

% Durum dosyasını güncelle
fid = fopen(durumFile, 'w', 'n', 'UTF-8');
if fid > 0
    fprintf(fid, '%s\n', jsonencode(durum, 'PrettyPrint', true));
    fclose(fid);
end

end

function el = sinyalAl(logs, ad)
try
    el = logs.getElement(ad);
catch
    try
        el = logs.find(ad);
    catch
        el = logs.get(ad);
    end
end
end

function ok = uuidMu(x)
ok = (ischar(x) || isstring(x)) && ~isempty(regexp(char(x), ...
    '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$', 'once'));
end

function [utc, yerel, ok] = zamanCoz(s)
utc = NaT('TimeZone', 'UTC');  yerel = utc;  ok = false;
if ~(ischar(s) || isstring(s)), return; end
tk = regexp(char(s), '^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$', 'tokens', 'once');
if isempty(tk), return; end
n = str2double(tk(1:6));
sn = n(6);  if ~isempty(tk{7}), sn = sn + str2double(tk{7}); end
if strcmp(tk{8}, 'Z')
    ofs = 0;
else
    ofs = (1 - 2*(tk{8}(1) == '-')) * (str2double(tk{8}(2:3))*60 + str2double(tk{8}(5:6)));
end
utc   = datetime(n(1), n(2), n(3), n(4), n(5), sn, 'TimeZone', 'UTC') - minutes(ofs);
yerel = utc;
yerel.TimeZone = '+03:00';
ok = ~isnat(utc);
end

function [rt, ru] = temelKomut(sen, mevcutDurum)
if isfield(sen, 'rk_t') && isfield(sen, 'rk_u') && ~isempty(sen.rk_t)
    rt = sen.rk_t(:)';  ru = sen.rk_u(:)';
elseif isfield(sen, 't_kesme')
    tkes = sen.t_kesme;
    if tkes <= 0,      rt = [0 25];       ru = [0 0];
    elseif tkes < 25,  rt = [0 tkes 25];  ru = [1 0 0];
    else,              rt = [0 25];       ru = [1 1];
    end
elseif nargin >= 2 && strcmp(mevcutDurum, 'deenergized')
    rt = [0 25];  ru = [0 0];
else
    rt = [0 25];  ru = [1 1];
end
end

function [bt, bu] = temelBaglan(sen)
if isfield(sen, 'baglan_t') && isfield(sen, 'baglan_u') && ~isempty(sen.baglan_t)
    bt = sen.baglan_t(:)';  bu = sen.baglan_u(:)';
else
    bt = [0 25];  bu = [0 0];
end
end

function [t, u] = darbeEkle(bt, bu, t1, t2)
t = unique([bt, t1, t2]);
u = max(interp1(bt, bu, t, 'previous', 'extrap'), double(t >= t1 & t < t2));
end

function v = degerAn(s, tq)
i = find(s.t <= tq, 1, 'last');
if isempty(i), v = NaN; else, v = s.x(i); end
end

function s = redYaz(m)
if m == 0, s = ''; return; end
p = {};
if bitand(m,1), p{end+1} = 'bekleme süresi dolmadı'; end
if bitand(m,2), p{end+1} = 'tahmini yük > P_geri'; end
if bitand(m,4), p{end+1} = 'gerilim aralık dışı / kararsız'; end
if bitand(m,8), p{end+1} = 'şebeke yok'; end
s = strjoin(p, '; ');
end

function s = secim(kosul, a, b)
if kosul, s = a; else, s = b; end
end

function s = jsonKacis(v)
s = char(v);
s = strrep(s, '\', '\\');
s = strrep(s, '"', '\"');
s = strrep(s, sprintf('\n'), '\n');
s = strrep(s, sprintf('\r'), '\r');
s = strrep(s, sprintf('\t'), '\t');
end

function y = olusturYanit(cid, mid, zaman, status, relayState, code, msg, reqState, actorId, expAt, hmacKeyHex)
envelope = struct('acknowledgedAt', zaman, ...
                  'actorId', actorId, ...
                  'code', code, ...
                  'commandId', cid, ...
                  'expiresAt', expAt, ...
                  'message', msg, ...
                  'meterId', mid, ...
                  'requestedRelayState', reqState, ...
                  'resultingRelayState', relayState, ...
                  'schemaVersion', '1.0.0', ...
                  'status', status);

sigBase64 = '';
if ~isempty(hmacKeyHex) && length(strtrim(hmacKeyHex)) == 64
    canonicalJsonStr = sprintf('{"acknowledgedAt":"%s","actorId":"%s","code":"%s","commandId":"%s","expiresAt":"%s","message":"%s","meterId":"%s","requestedRelayState":"%s","resultingRelayState":"%s","schemaVersion":"1.0.0","status":"%s"}', ...
        jsonKacis(zaman), jsonKacis(actorId), jsonKacis(code), jsonKacis(cid), jsonKacis(expAt), jsonKacis(msg), jsonKacis(mid), jsonKacis(reqState), jsonKacis(relayState), jsonKacis(status));
    sigBase64 = hesaplaHmac(strtrim(hmacKeyHex), canonicalJsonStr);
end

y = struct('schemaVersion', '1.0.0', ...
           'id', cid, ...
           'commandId', cid, ...
           'meterId', mid, ...
           'completedAt', zaman, ...
           'status', status, ...
           'outcome', status, ...
           'relayState', relayState, ...
           'code', code, ...
           'message', msg, ...
           'envelope', envelope, ...
           'algorithm', 'HMAC-SHA256', ...
           'signatureBase64', sigBase64);
end

function sigBase64 = hesaplaHmac(hexKey, msgStr)
try
    import javax.crypto.Mac;
    import javax.crypto.spec.SecretKeySpec;
    import java.lang.String;
    import java.util.Base64;

    len = floor(length(hexKey) / 2);
    keyBytes = zeros(1, len, 'int8');
    for k = 1:len
        val = hex2dec(hexKey(2*k-1 : 2*k));
        if val > 127, val = val - 256; end
        keyBytes(k) = int8(val);
    end

    keySpec = SecretKeySpec(keyBytes, 'HmacSHA256');
    mac = Mac.getInstance('HmacSHA256');
    mac.init(keySpec);

    jMsg = String(msgStr);
    rawBytes = mac.doFinal(jMsg.getBytes('UTF-8'));
    encoder = Base64.getEncoder();
    sigBase64 = char(encoder.encodeToString(rawBytes));
catch
    sigBase64 = '';
end
end

function atomikYaz(yanitDir, cid, veri)
geciciAd = fullfile(yanitDir, sprintf('.tmp.%s.%d.json', cid, randi(100000)));
hedefAd  = fullfile(yanitDir, sprintf('%s.json', cid));
fid = fopen(geciciAd, 'w', 'n', 'UTF-8');
if fid > 0
    fprintf(fid, '%s\n', jsonencode(veri, 'PrettyPrint', true));
    fclose(fid);
    movefile(geciciAd, hedefAd, 'f');
end
end

function ledgerEkle(ledgerFile, cid)
fid = fopen(ledgerFile, 'a', 'n', 'UTF-8');
if fid > 0
    fprintf(fid, '%s\n', cid);
    fclose(fid);
end
end
