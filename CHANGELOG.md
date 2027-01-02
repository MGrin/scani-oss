# Changelog

<!--
The heading SHAPE in this file is functional, not cosmetic.

release-please inserts each new release directly under this `# Changelog`
heading, immediately above the first heading that matches a version pattern
(`## [0.12.0]…`). Measured on this repo: commit b06ffc2, `chore(main): release
0.12.0`, whose CHANGELOG hunk is `@@ -1,5 +1,40 @@`.

The 0.13.0, 0.14.0 and 0.14.1 sections below are hand-written — those versions
were published without a git tag — and they are given version-shaped headings so
that a future release is inserted ABOVE them, in the right chronological place.
Retitle them to prose and the next release gets tucked underneath them instead.

For the same reason each of those sections repeats its own explanation rather
than sharing a preamble: anything written between `# Changelog` and the first
version heading stays there permanently, above every future release. This
comment is deliberately in that position; explanatory prose should not be.
-->

## [0.59.2](https://github.com/MGrin/scani-oss/compare/v0.59.1...v0.59.2) (2027-01-02)


### Bug Fixes

* **history:** look for a new holding's days by its own oldest record ([25e9dc4](https://github.com/MGrin/scani-oss/commit/25e9dc479efe1a9bb7399e8ef715233ef15432e9))
* **returns:** the worker no longer computes returns while history is rebuilt ([18f65e8](https://github.com/MGrin/scani-oss/commit/18f65e8d0cd8d7bcd2a01ffeed7a662e76783d1a))

## [0.59.1](https://github.com/MGrin/scani-oss/compare/v0.59.0...v0.59.1) (2027-01-02)


### Bug Fixes

* **history:** a day that cannot be kept for a retry does not fail the import ([d1cfb72](https://github.com/MGrin/scani-oss/commit/d1cfb72ce2cb6a46bce962b2f078baa48b6856bd))
* **history:** ask for a new holding's past as far as its oldest record ([f914f68](https://github.com/MGrin/scani-oss/commit/f914f680af6dbae769d6b33490c62e6bd05caeab))
* **history:** join a stopped rebuild only to one that still waits ([3a2e2fe](https://github.com/MGrin/scani-oss/commit/3a2e2fec6bdd7044bac1ae5ca8cf753ae094e63b))
* **history:** rebuild the days a first reported balance or a replaced edit moves ([186c797](https://github.com/MGrin/scani-oss/commit/186c7972a2c24d972b602c5039e0b3405ed4b314))
* **history:** keep the second rebuild of a user that low memory stops ([c5e59ad](https://github.com/MGrin/scani-oss/commit/c5e59ad87b6b8949c29c95f0533d2052e50a64b8))
* **history:** the night rebuilds old days that were missed or priced late ([90c6b10](https://github.com/MGrin/scani-oss/commit/90c6b108200685ca2d8d85710ed0b2e4e2136133))

## [0.59.0](https://github.com/MGrin/scani-oss/compare/v0.58.3...v0.59.0) (2027-01-02)


### Features

* **app:** remove an institution you added by hand once it has no accounts ([8a25d3d](https://github.com/MGrin/scani-oss/commit/8a25d3d2b3f8ae5150937f0301cfe14a2a1a4b45))


### Bug Fixes

* adding or removing holdings no longer rebuilds years of history again ([d612109](https://github.com/MGrin/scani-oss/commit/d612109e885b35419e59b958d1ff2602f8782ad4))
* **app:** file field by keyboard, one-off bills, and what an import added ([d975a7b](https://github.com/MGrin/scani-oss/commit/d975a7bbe7d3d8633cd8220aa84775dd6e243fb9))
* **history:** a late row also rebuilds the earlier days it moves ([c9a47d0](https://github.com/MGrin/scani-oss/commit/c9a47d0a7c2176b4f10044400445d8c3bec3d198))
* **history:** a transfer into a hand-kept holding asks from its own date ([e8efdc0](https://github.com/MGrin/scani-oss/commit/e8efdc0617eb57e329b9a9426496145c5bd1ee7c))
* **holdings:** a change that was answered "timed out" is no longer saved later all the same ([f13aa34](https://github.com/MGrin/scani-oss/commit/f13aa3475a29de4a7953f05dc339163cd73433b1))
* **import:** a broker file uploaded again no longer counts a payment twice when its ID is on another event too ([94aa21f](https://github.com/MGrin/scani-oss/commit/94aa21ffc124e51fd284c596b0c3ebb64e675677))
* **import:** a price refresh or a budget app import no longer makes another change fail at the same moment ([8df9019](https://github.com/MGrin/scani-oss/commit/8df9019689f083f07782c909f37f7be87c741f17))
* **review:** the chart of an account no longer shows money of a transfer answer you took back ([51b67c7](https://github.com/MGrin/scani-oss/commit/51b67c7946732f6ee5660e6525312bee40c1b671))
* **review:** undoing an older explanation that named a fee also removes the fee ([98fa1ab](https://github.com/MGrin/scani-oss/commit/98fa1abfbeb1bc209f22b405e88bdae41ecf6072))
* **review:** undoing the explanation of money you typed as added no longer changes what answering a transfer again does ([988f907](https://github.com/MGrin/scani-oss/commit/988f907d50d45f5234073fb47ce759ba0a5f5792))
* **sync:** a slow balance sync or first exchange import is saved, not rolled back at its limit ([c3c0ba8](https://github.com/MGrin/scani-oss/commit/c3c0ba899125598e46222a1dfdefef5386c99e6a))
* **wallet:** a confirmed wallet import runs as a job and is added once ([f056499](https://github.com/MGrin/scani-oss/commit/f05649943bd3a6d96ae3445f5f107d90d92a3b0d))
* **wallet:** cancelling a wallet import adds nothing, or is refused ([fe4d497](https://github.com/MGrin/scani-oss/commit/fe4d49708c03a5cebe573d44ae8c255cf133ec0b))

## [0.58.3](https://github.com/MGrin/scani-oss/compare/v0.58.2...v0.58.3) (2027-01-02)


### Bug Fixes

* **import:** a Trading 212 ID used for two different events no longer turns the first event into the second ([8e03ab6](https://github.com/MGrin/scani-oss/commit/8e03ab6494c1897b542cbb57a4952e7ab0c0fb2c))
* **review:** answering a transfer again after undoing it no longer adds its amount twice, or loses it ([2570dbf](https://github.com/MGrin/scani-oss/commit/2570dbf27cd951b748e24fc76bb91cee0ea76ea3))
* **review:** answering the same transfer twice at the same moment no longer adds its amount twice ([7ecc558](https://github.com/MGrin/scani-oss/commit/7ecc558b26a1b518f7bf99287edb9b7cbb9a6bd5))
* **review:** putting a retired explanation back also updates the balance shown of an account that was there before ([1728f00](https://github.com/MGrin/scani-oss/commit/1728f00b313a7c2977e303c54c9bab49201ef1a5))
* **review:** retiring an explained balance change works again after a balance was typed, and a refusal gives its real reason ([4438f5e](https://github.com/MGrin/scani-oss/commit/4438f5ed271c6218da2e4165d717751a52c556a8))
* **review:** taking back a transfer you declared no longer changes what answering another one again does ([be1d572](https://github.com/MGrin/scani-oss/commit/be1d572211bb6272605482ac22746f75f63dfa4f))
* **review:** undoing an older explanation of a balance change also removes the entry it recorded ([27cf878](https://github.com/MGrin/scani-oss/commit/27cf87835282847493aea9ba859864afd0473de9))
* **review:** undoing and answering transfers at the same moment no longer makes one of them fail ([44d99a1](https://github.com/MGrin/scani-oss/commit/44d99a1a49fa460ccba5392e7051eaf3ae40e890))

## [0.58.2](https://github.com/MGrin/scani-oss/compare/v0.58.1...v0.58.2) (2027-01-01)


### Bug Fixes

* **import:** an amount beside shares delivered to or from Trade Republic is not added to the cash ([c07538e](https://github.com/MGrin/scani-oss/commit/c07538e8d9f924aa0b15187f7d1c4ec8844bd713))
* **import:** uploading a Trade Republic or Trading 212 file again no longer gives a wrong cash total in rare cases ([ccd42ee](https://github.com/MGrin/scani-oss/commit/ccd42eeb0c02f28863fc04953920d4e63e645da0))
* **review:** an answer about a balance gap is not retired when an undo could not put its amount back ([cad90ea](https://github.com/MGrin/scani-oss/commit/cad90ea4afd0fedef8e5068009004ed2d85c6ad5))
* **review:** taking back an answer also takes its amount out of an account the answer opened and another transfer used since ([6192aed](https://github.com/MGrin/scani-oss/commit/6192aedf271f8ade4ea513d399c39a78653f8f59))
* **review:** the text before changing an answer says that the amount a holding was opened with comes off ([d8970d5](https://github.com/MGrin/scani-oss/commit/d8970d5a55547f1cab2fc2131f70035ad4c4458e))

## [0.58.1](https://github.com/MGrin/scani-oss/compare/v0.58.0...v0.58.1) (2027-01-01)


### Bug Fixes

* a slow human check at sign-in no longer looks like a failed one ([6dbaed5](https://github.com/MGrin/scani-oss/commit/6dbaed5d6c19bfbef199a6defa156e6d00594ac8))
* **app:** an installed app always gets the current boot-recovery.js ([014f21b](https://github.com/MGrin/scani-oss/commit/014f21bb337cfc7e3913b7fe872d0b142b1836ce))
* **import:** a Trade Republic file imported before 0.58.0 can be uploaded again without counting its cash twice ([a808af0](https://github.com/MGrin/scani-oss/commit/a808af03c1b2cda90aa0fb60ce30595829ed09e7))
  Correction: this is about files imported before 0.57.0, not 0.58.0. Uploading such a file again with 0.57.0 or 0.58.0 counted its cash twice. See the upgrade notes of 0.58.1.

## [0.58.0](https://github.com/MGrin/scani-oss/compare/v0.57.0...v0.58.0) (2027-01-01)


### Features

* **payments:** an ended payment can be brought back ([225aa46](https://github.com/MGrin/scani-oss/commit/225aa4609d55f9857bbf8355364fc2f156839bf2))
* **pricing:** price a share from a broker's CSV by its ISIN ([830ee06](https://github.com/MGrin/scani-oss/commit/830ee069e056de79400a321a715873541e6a3602))


### Bug Fixes

* **app:** the demo no longer offers a cash funding report it cannot load ([c774541](https://github.com/MGrin/scani-oss/commit/c774541aa7e3a85539629f37443141421daf7ee0))
* choosing from a list in a phone-size form no longer drags the form ([995c994](https://github.com/MGrin/scani-oss/commit/995c994b5a3e5c4016d4fceb36c4801e4db9c63b))
* **returns:** Home waits for the current return instead of drawing an earlier one ([77bd872](https://github.com/MGrin/scani-oss/commit/77bd872168ba576e01f753da2eac60d81c3114db))

## [0.57.0](https://github.com/MGrin/scani-oss/compare/v0.56.0...v0.57.0) (2027-01-01)


### Features

* add explicit monthly category budgets ([f87d3b3](https://github.com/MGrin/scani-oss/commit/f87d3b3456c21920226b1e7199c15309616fb9c8))
* add format5 compatibility with true restores held ([5d9efc9](https://github.com/MGrin/scani-oss/commit/5d9efc9e6db2d5d8d7fb0466e624fd66d83db4cf))
* add monthly category spending reports ([5826006](https://github.com/MGrin/scani-oss/commit/58260064db834b223495f2ec14ee1ac06e4dc722))
* add rollover compatibility model and A write refusals ([cbd301f](https://github.com/MGrin/scani-oss/commit/cbd301f878cae3fba7f9186f92c2aa9907a37673))
* add rollover-compatible read and export controls ([af7aaa8](https://github.com/MGrin/scani-oss/commit/af7aaa8fa8ff375a827a32967593c205ea1e00ce))
* add snapshot-consistent bounded rollover reads ([1880fa9](https://github.com/MGrin/scani-oss/commit/1880fa98940f15f3d0df432986396560f126b4b5))
* allow validated monthly rollover settings ([0f6c3d3](https://github.com/MGrin/scani-oss/commit/0f6c3d3e69ca8a594b024275de0c736fd7872efa))
* **backup:** add monthly budget compatibility layer ([44e54c1](https://github.com/MGrin/scani-oss/commit/44e54c10b1b9c9e7299196586bc78ae491c54881))
* expose opt-in rollover in the monthly budget editor ([8aa6f87](https://github.com/MGrin/scani-oss/commit/8aa6f87b89ed52accde7c3409b58eedf2388933c))
* **portfolio:** report recorded monthly account cash funding ([2fdfc13](https://github.com/MGrin/scani-oss/commit/2fdfc13cac1cb1528aaeea4f6b4faf55dbb23dd8))
* restore strict rollover-enabled monthly budgets ([4656cc9](https://github.com/MGrin/scani-oss/commit/4656cc95090ae8f3f6b38d210cba8cf0132a95ae))
* **spending:** compare paired UTC monthly periods ([7c75ef6](https://github.com/MGrin/scani-oss/commit/7c75ef6b0845837ab83213828ef418fcccb19201))
* **spending:** export the monthly category overview as CSV or Excel ([e888785](https://github.com/MGrin/scani-oss/commit/e888785e910e4ae4f93f26139fe388099f6a7d20))
* **api:** a program can read a user's bills, with a token that reads bills only ([c3a675f](https://github.com/MGrin/scani-oss/commit/c3a675f790c4dcec4a8d8562f520e566607c4aac))
* **import:** read the CSV exports of Trade Republic, Trading 212 and DEGIRO; a share from them has no price yet ([073dc9e](https://github.com/MGrin/scani-oss/commit/073dc9efd5aa77d44cc1918065c1a9fa6681ebfd))


### Bug Fixes

* align rollover acceptance with native test runners ([dabdf7e](https://github.com/MGrin/scani-oss/commit/dabdf7e5a8c403a83fe18094591fa6cd4109fccf))
* **auth:** two-step sign-in after an e-mail link keeps the return address ([dd83c7a](https://github.com/MGrin/scani-oss/commit/dd83c7a2e2caef7e431d1012285785e9b430a2ab))
* **budgets:** keep fiat visibility shared across creators ([dda5a10](https://github.com/MGrin/scani-oss/commit/dda5a10ff35dfae4e80369f287d18f6e90c481c9))
* close restore-header and overview-scope bypasses ([e409568](https://github.com/MGrin/scani-oss/commit/e4095680f13b93de6f2da4cbc49768ea48c96244))
* keep spending report copy translation-safe ([a8e1d82](https://github.com/MGrin/scani-oss/commit/a8e1d827b2d4ca07882331e149930cb21f32ce56))
* **portfolio:** distinguish row authority from fee groups ([e124e17](https://github.com/MGrin/scani-oss/commit/e124e172df7c718596e7561374822eb7cb154675))
* **portfolio:** prove exact paired arrival coverage ([519d0a9](https://github.com/MGrin/scani-oss/commit/519d0a9f2c1e8534f1e9ff3aa646722c5d87e95a))
* **portfolio:** validate cash funding split economics ([3ef58ac](https://github.com/MGrin/scani-oss/commit/3ef58ac53feb05f86d73949406bf4e8ad622f1bd))
* **pricing:** a token with a contract is never priced as another coin with its ticker ([b2dc2f9](https://github.com/MGrin/scani-oss/commit/b2dc2f9e6db3ce5228444a618c31d0998527fd4b))
* **pricing:** value a share in the currency and unit its price is sent in ([4080b99](https://github.com/MGrin/scani-oss/commit/4080b996e557d9025efef20f037a4e356f29371c))
* **spending:** explain overview-only export scope ([6bd602a](https://github.com/MGrin/scani-oss/commit/6bd602af3ab05fcf526cf5bd7d5ce58028946351))
* **spending:** keep month instants compatible with UTC guard ([00a9a97](https://github.com/MGrin/scani-oss/commit/00a9a970ba78fa2821b78911007d854a45db0cf0))
* **spending:** preserve recovery scope and exact cap metadata ([cece47c](https://github.com/MGrin/scani-oss/commit/cece47cf1f087e951b98ccb6b9d33f6678988907))
* **sync:** wait for slow broker reports, and release only the lock you hold ([f681c9c](https://github.com/MGrin/scani-oss/commit/f681c9cc3a6b8c219fde92e75fb6b3616411bf86))
* **ui:** separate budget comparisons from edit sheets ([abc4d8d](https://github.com/MGrin/scani-oss/commit/abc4d8d7ca1616b8b9900e465dd9e3135b46846b))
* **worker:** a balance sync that re-reads stored rows no longer rebuilds history ([74e30e7](https://github.com/MGrin/scani-oss/commit/74e30e7380bedfd32dd6ce4f6d2c9ad3d83a6a6a))
* **worker:** the database backup no longer holds the dump in memory ([7f9d8ec](https://github.com/MGrin/scani-oss/commit/7f9d8ec83e9f5af365a933449e00d03335107685))
* **auth:** signing in by e-mail link keeps the whole return address ([ea092fa](https://github.com/MGrin/scani-oss/commit/ea092fa5444730d1ea2849692564face2cea08de))
* **auth:** return addresses with control characters are refused ([53d6b30](https://github.com/MGrin/scani-oss/commit/53d6b3031014af551d7501c4fbea538392d2ae64))
* **app:** recover when the entry script or the session check fails during a deploy ([6eddcc7](https://github.com/MGrin/scani-oss/commit/6eddcc746bc395f7e938c1e91f028af9e4acab53))
* **sync:** a refresh that meets a slow or refusing provider says so ([ed81672](https://github.com/MGrin/scani-oss/commit/ed81672c0ac98fdb57fc4e02a1ea93a6f57705c2))
* **pricing:** report a CoinGecko rate limit only when the retries run out ([767c7a7](https://github.com/MGrin/scani-oss/commit/767c7a7a9f93c2b668aa084e434a6e16b221911d))
* **self-hosting:** clearer first-boot and rerun guidance ([7db4770](https://github.com/MGrin/scani-oss/commit/7db4770b1f347d3fd382e778dafc530183b93f1b))
* **tests:** declare the dependency of the export tests ([4a34ee7](https://github.com/MGrin/scani-oss/commit/4a34ee7ef82c9e3a098a07d27eb019568a109c15))
* **budgets:** read a month's budget categories once ([66927e3](https://github.com/MGrin/scani-oss/commit/66927e3756e9f6d65402e362edc927bca05554f6))

## [0.56.0](https://github.com/MGrin/scani-oss/compare/v0.55.6...v0.56.0) (2026-11-23)


### Features

* **categories:** add account-scoped saved rules with preview and undo ([36d9ca1](https://github.com/MGrin/scani-oss/commit/36d9ca17b18a48b4b09e0e7cc7cc43e33f16de0b))
* **observability:** record bounded overview request measurements ([0d82231](https://github.com/MGrin/scani-oss/commit/0d82231f2f6ea179c91c82c0dc13ad5f76051c77))
* **valuation:** read current values from guarded holding quotes ([5424bfb](https://github.com/MGrin/scani-oss/commit/5424bfbd3fcc26e6a00743ec556f2323a00a0225))


### Bug Fixes

* **categories:** serialize erasure with saved rule operations ([38c6a15](https://github.com/MGrin/scani-oss/commit/38c6a1504be784874272c1b22b9736abf7840ef8))
* **self-hosting:** preserve first-install recovery during upgrades (SC-1791) ([0eb4cba](https://github.com/MGrin/scani-oss/commit/0eb4cba1a1852ddecaf206eccdf740a600230017))
* **self-hosting:** stop old writers before upgrade migrations (SC-1791) ([789ecbb](https://github.com/MGrin/scani-oss/commit/789ecbb2e8146c6cd408fe89ce03e5dcd88d58d1))
* **ux:** clarify holding removal, imports and demo freshness ([4e994dd](https://github.com/MGrin/scani-oss/commit/4e994dd483de1ac03d5d201419912c0a96e0ca1c))
* **valuation:** avoid currency waits while callers hold holdings ([9feb538](https://github.com/MGrin/scani-oss/commit/9feb538c3e95d89276865fff157cc73f50769acd))
* **valuation:** invalidate reassigned quotes and validate identity ([93be2ca](https://github.com/MGrin/scani-oss/commit/93be2caa203d0646323bda10266979b80cdaf49c))
* **valuation:** keep hidden fallback outside the visible price fingerprint ([e0bfd34](https://github.com/MGrin/scani-oss/commit/e0bfd347896e67ed77df52b22687d708dfbe728b))
* **valuation:** make direct financial readers honor invalidation ([8f7ff5f](https://github.com/MGrin/scani-oss/commit/8f7ff5fba10d9d47ae3b0954dc7cb0361263ca62))
* **valuation:** preserve hidden details and settle concurrent cache writes ([2e81d2f](https://github.com/MGrin/scani-oss/commit/2e81d2f28409930d80ee83da6c4883b000f421c8))
* **valuation:** recompute guarded quotes when undoing agent writes ([c0df026](https://github.com/MGrin/scani-oss/commit/c0df02690fd898bc655cc68cc18b1f016ea7c544))

## [0.55.6](https://github.com/MGrin/scani-oss/compare/v0.55.5...v0.55.6) (2026-11-04)


### Bug Fixes

* **coingecko:** a call waiting for a slot re-checks the 429 pause before it goes out ([2523d52](https://github.com/MGrin/scani-oss/commit/2523d52d4cdec24800cf49f0d06091df531798f0))
* **home:** keep no line under the hero when the window has no history ([ea95c59](https://github.com/MGrin/scani-oss/commit/ea95c590bb63ead5a0e72919352fb735b4706a17))

## [0.55.5](https://github.com/MGrin/scani-oss/compare/v0.55.4...v0.55.5) (2026-10-27)


### Bug Fixes

* **app:** Home leaves an empty tile out from its first frame (SC-1773) ([9677e09](https://github.com/MGrin/scani-oss/commit/9677e09c80c758f1e7c14cad97686779b7323b25))
* **home:** keep the hero's coverage line while the rollup catches up ([0a217e0](https://github.com/MGrin/scani-oss/commit/0a217e03989c887a2646ebfd038c1375005b9ced))
* **returns:** a store hit is kept as the latest answer too ([76d12f7](https://github.com/MGrin/scani-oss/commit/76d12f75ddf88e49da2ef6276b4d66f477ffa722))
* **returns:** the hero's custom windows find yesterday's answer ([e9d3cd0](https://github.com/MGrin/scani-oss/commit/e9d3cd0cecde7facf16155bc9e030a364b92ed98))


### Performance Improvements

* **returns:** Home gets the last returns at once after a write ([a8f41bd](https://github.com/MGrin/scani-oss/commit/a8f41bd81172f0a5e23353793c8b771c45ceac9f))

## [0.55.4](https://github.com/MGrin/scani-oss/compare/v0.55.3...v0.55.4) (2026-10-27)


### Bug Fixes

* **app:** a transient API failure no longer strands the app on an error screen ([d4a6ef9](https://github.com/MGrin/scani-oss/commit/d4a6ef920cf66a787d6ee3c96c7dbe6f60a6e2d2))
* **coingecko:** after a 429 nothing goes out until its penalty has passed ([ea55ee9](https://github.com/MGrin/scani-oss/commit/ea55ee9a658adcf94e3cc6eb58270a4ddc1584c3))
* **e2e:** give the a11y walk's history entries a fresh router key (SC-1764) ([84d8a2f](https://github.com/MGrin/scani-oss/commit/84d8a2ffc7723a8715a1f012f22acdf3d9d84aca))
* **e2e:** run the E2E job on ubuntu-26.04 again (SC-1764) ([27b4610](https://github.com/MGrin/scani-oss/commit/27b4610e9ffd629f818a5eadd9cd74a937c20d77))
* **worker:** a history rebuild reaches no further back than the user's records ([6002355](https://github.com/MGrin/scani-oss/commit/60023558ece99ae965e884e2aea11b82975cb12f))


### Performance Improvements

* **returns:** the worker precomputes Home's returns into a cache both API machines share ([9936b71](https://github.com/MGrin/scani-oss/commit/9936b717ff74737146f2a78f26eecc9060062a48))

## [0.55.3](https://github.com/MGrin/scani-oss/compare/v0.55.2...v0.55.3) (2026-10-23)


### Bug Fixes

* **bitcoin:** wallet detection falls back to mempool.space while blockchain.info is rate-limiting ([c0f9bc2](https://github.com/MGrin/scani-oss/commit/c0f9bc24a51fa1b82ca699e2bd9633a02e9908a5))

## [0.55.2](https://github.com/MGrin/scani-oss/compare/v0.55.1...v0.55.2) (2026-10-23)


### Bug Fixes

* **settings:** the area list waits for the agents decision, so the row never lands late ([a6da058](https://github.com/MGrin/scani-oss/commit/a6da058107b3784aeb89994b22e3d66600f86471))

## [0.55.1](https://github.com/MGrin/scani-oss/compare/v0.55.0...v0.55.1) (2026-10-23)


### Bug Fixes

* **auth:** one passkey ceremony at a time, so the button is not cancelled by a late autofill ([cbe1920](https://github.com/MGrin/scani-oss/commit/cbe1920d6802a69792c88fb5773f41df66073a0d))
* **rate-limiter:** a user's CoinGecko search goes first inside the one budget ([e4ef65d](https://github.com/MGrin/scani-oss/commit/e4ef65d4948fdd70a91c05935df472b5b3207d94))
* **tokens:** a pick right after the user's own search is confirmed, not refused ([a0b3072](https://github.com/MGrin/scani-oss/commit/a0b3072e9fb1ad91c599155aa58be447c4baf9f1))

## [0.55.0](https://github.com/MGrin/scani-oss/compare/v0.54.0...v0.55.0) (2026-10-22)


### Features

* **accounts:** a Statements section in the account details (SC-1656) ([d1b2a7b](https://github.com/MGrin/scani-oss/commit/d1b2a7bc7e85749563198bc8713e422455a911cf))
* **accounts:** delete one account from its own peek (SC-1746) ([3a2d447](https://github.com/MGrin/scani-oss/commit/3a2d4475795d26dd48cc52bcbed3167dd4bfb665))
* add Litecoin wallet imports with validated mainnet addresses ([80b4339](https://github.com/MGrin/scani-oss/commit/80b4339eb8e26bf2169912e5c6fec887dd01b0ec))
* **app:** a Settings switch for AI category suggestions, and their note (SC-1695) ([ec5d1a2](https://github.com/MGrin/scani-oss/commit/ec5d1a21e2e962806f24567c7a66adabebcc7442))
* **app:** the alert sheet starts on the linked account, figure fields first (SC-1727) ([2793fc2](https://github.com/MGrin/scani-oss/commit/2793fc2cd968e5d6bdf5a0da7a284d48f6c27724))
* **backup:** uploaded documents travel with a backup (SC-1662) ([bafab2b](https://github.com/MGrin/scani-oss/commit/bafab2b8fe2600951bf7ebf272a0d5e5a8b57def))
* categorize by transaction type where there is no payee text (SC-1720) ([1c30dcf](https://github.com/MGrin/scani-oss/commit/1c30dcf21b5b15d9c727a7333b7399c5fe3e02e5))
* **dev-stack:** frozen installs fetch through a local npm cache when one answers (SC-1748) ([f5c8d8f](https://github.com/MGrin/scani-oss/commit/f5c8d8f84814d5aabf7a5be7cf58d6a577e767f1))
* **domain:** a person with no categories gets the whole starter set (SC-1722) ([91762a3](https://github.com/MGrin/scani-oss/commit/91762a301bfc1c7a2d0da7d1ad658f011fb27ee3))
* **file-import:** MT940 and CAMT.053 statements import (SC-1726) ([9c80951](https://github.com/MGrin/scani-oss/commit/9c809518968fcbe8c2099635de8de403b6bc3897))
* **household:** Household page follows the Accounts pattern; More drawer reorder (SC-1712) ([2dab5f1](https://github.com/MGrin/scani-oss/commit/2dab5f16ef6c9419f0f15df69a49ac2227a3f3e4))
* **import:** XLSX statements, and .xls files that are really HTML or XML (SC-1734) ([b4fd3ac](https://github.com/MGrin/scani-oss/commit/b4fd3acb76532bfa68df4dc041f49c3ffe147b0f))
* **integrations:** hosted bunq notice names the statement to export (SC-1729) ([5a059c2](https://github.com/MGrin/scani-oss/commit/5a059c2baec230a0cfd9b6fb290e5737f7d36289))
* **integrations:** say a bunq key can move money; guard read-only (SC-1729) ([f7a6c7e](https://github.com/MGrin/scani-oss/commit/f7a6c7ec9b7325c5da43f3319ea4071c0af6d3b5))
* **jobs:** a single account refresh row names its account (SC-1724) ([b426390](https://github.com/MGrin/scani-oss/commit/b426390f803edd871b6d8bb2c8287301ba278a54))
* **observability:** trace every getReturns call, tagged cold or warm (SC-1745) ([7930ba7](https://github.com/MGrin/scani-oss/commit/7930ba7be825d08c33ea3f3322760deb678c6724))
* **providers:** Fio banka read-only token connector, self-hosted only (SC-1732) ([656deac](https://github.com/MGrin/scani-oss/commit/656deac0f5cdc2f7a5e8371f190cc2d8085cbae5))
* **providers:** Investec connector, read-only, self-hosted only (SC-1731) ([2d258e1](https://github.com/MGrin/scani-oss/commit/2d258e10cbac663d4c9d71beebf2e2fffb0ed90e))
* **shadow:** count typed values that disagree with the engine (SC-1628) ([936a717](https://github.com/MGrin/scani-oss/commit/936a71779f42069cf381b07f3e86d29e2cbd0332))


### Bug Fixes

* a 7-day history rebuild asks only for its 7 days of prices, and remembers what providers lacked (SC-1725) ([274cafb](https://github.com/MGrin/scani-oss/commit/274cafb00b62168dd06aab73398c1fdfd22dbfb1))
* a rejected exchange key is not used again until its owner replaces it (SC-1728) ([abbd078](https://github.com/MGrin/scani-oss/commit/abbd0783432338f291eb2ef17c059fe17a881f93))
* **accounts:** the sheet says why a token stopped, and a connected account is not "by hand" (SC-1733) ([c432221](https://github.com/MGrin/scani-oss/commit/c432221316e0e8af0bb6b93a2b89d258763e422f))
* **agent-writes:** the first movement on a holding can be undone (SC-1682) ([15dcfa5](https://github.com/MGrin/scani-oss/commit/15dcfa5539eedef306166e5f599bb4f58f4f7e4c))
* **api:** a token check that cannot reach the database answers 503, not 500 (SC-1762) ([7d08ce8](https://github.com/MGrin/scani-oss/commit/7d08ce8db1c7ce04bd14211a1c81744742fb3e83))
* **app:** coalesce realtime invalidations, one refresh per burst (SC-1754) ([28c6bb4](https://github.com/MGrin/scani-oss/commit/28c6bb4d4f928e5875ab6a6c054913f3a791451b))
* **app:** the Bills tile says "Nothing due soon"; the allocation-fold visual opens the peek (SC-1703) ([4115052](https://github.com/MGrin/scani-oss/commit/411505250cbea052cc5a62ea5e13e81164b77740))
* **app:** the returnTo allow-list is read per call, not frozen at import (SC-1752) ([4fa1b2e](https://github.com/MGrin/scani-oss/commit/4fa1b2e27ca531ded6cb8e138655bdc4b0706262))
* **auth:** the passkey prompt is not bounded by the 15 s auth deadline (SC-1752) ([0f45900](https://github.com/MGrin/scani-oss/commit/0f45900f3697333fef3e96f0d816c3fdc47d1159))
* **db:** BaseRepository list reads return rows in id order (SC-1635) ([5ffbd77](https://github.com/MGrin/scani-oss/commit/5ffbd77e8a094b7ce26a8fc5bc7f5098c17c2d35))
* **db:** settle every query on a reserved connection after its socket dies (SC-1761) ([745a22d](https://github.com/MGrin/scani-oss/commit/745a22df8202ddba1b57bd9e494f03ac697fa56b))
* **feeds:** a holding's cache is rewritten once evidence dated after now happens (SC-1633) ([804a5d8](https://github.com/MGrin/scani-oss/commit/804a5d810a848dd1dff8ab75a3132a528af8eeca))
* **gaps:** retire and undo keep a copied row in SQL, so its numbers come back exact (SC-1626) ([e3f80d8](https://github.com/MGrin/scani-oss/commit/e3f80d86e723cc9a74b2a74594c824de9b841f6c))
* **holdings:** match statement sources with starts_with in the SC-1634 migration ([8b61c37](https://github.com/MGrin/scani-oss/commit/8b61c377972840a4d52ca1004fa659f0c161e5d8))
* **holdings:** superseding an edit refreshes the holding's cache (SC-1666) ([d98c8b7](https://github.com/MGrin/scani-oss/commit/d98c8b79d4f4361cd874dba424fbcf7293b90326))
* **home,settings:** pages show once, together, and nothing moves after (SC-1742) ([feb8d44](https://github.com/MGrin/scani-oss/commit/feb8d4416ef8d2df22e4c4b14b2c162f6dffda58))
* **home:** Top holdings lists each symbol once, and returns survive a rebuild (SC-1707) ([bae17f5](https://github.com/MGrin/scani-oss/commit/bae17f59bbefad139565655cd1628a41e670abb8))
* **import:** the currency question starts on the file's own currency, or on nothing (SC-1735) ([d6f3228](https://github.com/MGrin/scani-oss/commit/d6f32280542b8b89fc304f601d244e9fa2114455))
* **jobs:** a cancelled or finished job row stays terminal (SC-1607) ([960b4f6](https://github.com/MGrin/scani-oss/commit/960b4f6a97adc177fb450135d265d23420f504f6))
* **jobs:** a failed job says why it failed (SC-1711) ([0e9e040](https://github.com/MGrin/scani-oss/commit/0e9e0408af742a57d1edbd9cedf9711e793b0dd5))
* **jobs:** a scheduled job's lock lives on its own client, so a dropped connection cannot hang the step (SC-1763) ([b1ffb3a](https://github.com/MGrin/scani-oss/commit/b1ffb3aff195dffcbc706167397392ab843975a8))
* **jobs:** job progress survives a status report, and review items refresh when a job ends (SC-1715) ([0df8619](https://github.com/MGrin/scani-oss/commit/0df86198ed0165b294ba75bc80651d790a82ab25))
* **jobs:** no payload value can put ':' in a user job id (SC-1710) ([7736935](https://github.com/MGrin/scani-oss/commit/773693559ee098294b290218caf43ab12c8e26be))
* **jobs:** the balance note says what was computed (SC-1736) ([b9a0598](https://github.com/MGrin/scani-oss/commit/b9a0598c98c990471b5980b4057a2290385641bc))
* **landing:** walkthrough opens Returns and Bills on their titles; captions are whole sentences (SC-1719) ([6a91a6b](https://github.com/MGrin/scani-oss/commit/6a91a6b226aab080d19420786c1add976a15deee))
* name the kept alert tables until their drop (SC-1727) ([a2e696c](https://github.com/MGrin/scani-oss/commit/a2e696cea7dc0c166b9b26cd26b2302cce56e03c))
* **privacy:** migration archive tables go with the rows they copied (SC-1753) ([d320a4c](https://github.com/MGrin/scani-oss/commit/d320a4c5d63696dbe2bab2b7b16ad1b8e994c7a3))
* **providers:** keyless CoinGecko spaces its calls, and a retry takes a slot (SC-1706) ([50cfe18](https://github.com/MGrin/scani-oss/commit/50cfe1821e5e64f30b9eb31d782ebf5668c71ec5))
* **providers:** leave blockchain.info alone after a 429, read the balance from mempool.space (SC-1716) ([a759e66](https://github.com/MGrin/scani-oss/commit/a759e66c5eafd489a1a901d6077ba713cb9c01c1))
* **returns:** drift evidence judges checkpoints in one pass (SC-1745) ([87c1220](https://github.com/MGrin/scani-oss/commit/87c1220c83d6f290e84f1653010e31c053b48e99))
* **returns:** skip the days before a holding counts in the value range (SC-1745) ([0cb75f0](https://github.com/MGrin/scani-oss/commit/0cb75f0a44a6cd5b15e5c39dbae630015bfb231d))
* **rollup:** full rebuilds stop creeping back, and rollup rows go with what they describe (SC-1627) ([9c947e1](https://github.com/MGrin/scani-oss/commit/9c947e1984525057d15119ee5f96bcf10dcca504))
* **self-host:** bind, record and print the port compose will use (SC-1709) ([972b510](https://github.com/MGrin/scani-oss/commit/972b510d3a9477e6cff2c527405464e1329b2f9a))
* **settings:** rows on a full account arrive with their area, and nothing moves (SC-1743) ([d958b0c](https://github.com/MGrin/scani-oss/commit/d958b0cea91e39b603e83cd08a3459fd816f277a))
* **ui:** a row's mark shows its letter until the logo has loaded (SC-1699) ([4f38a4a](https://github.com/MGrin/scani-oss/commit/4f38a4a83978ba6535c090ed7e3cae67cb0bcc73))
* **v3:** the page moves 1:1 with the finger while the phone bars slide (SC-1714) ([f1bc4f7](https://github.com/MGrin/scani-oss/commit/f1bc4f75463b253d12c94de4504bd451861e1ff8))
* **worker:** a Postgres connection drop the worker survives reports as a warning (SC-1738) ([4b0ef92](https://github.com/MGrin/scani-oss/commit/4b0ef9290c8e62525c740303b22886c21645b376))
* **worker:** an expired exchange key waits on its owner, not on a page (SC-1749) ([a95d585](https://github.com/MGrin/scani-oss/commit/a95d585fd84d1fb23ca5cf8f0c52984da977d2e8))
* **worker:** the hourly AI categorize step stops in time and resumes next hour (SC-1704) ([6b1a826](https://github.com/MGrin/scani-oss/commit/6b1a8263931d8f3c09eb5da78dc2925afb21b236))


### Performance Improvements

* **portfolio:** read each holding's newest rollup row by LATERAL (SC-1741) ([0258a26](https://github.com/MGrin/scani-oss/commit/0258a2672b8d6a9e364c80f2a6383b759cde637e))
* **returns:** bounded reads for measured days and the data version (SC-1741) ([644a440](https://github.com/MGrin/scani-oss/commit/644a44003e0b37237c81151fa1fde10cd44dad22))

## [0.54.0](https://github.com/MGrin/scani-oss/compare/v0.53.0...v0.54.0) (2026-10-11)


### Features

* an opt-in bills calendar feed (SC-1654) ([7739842](https://github.com/MGrin/scani-oss/commit/77398426674cf3ba3958bb9bb381cc2cc0438069))
* **api:** a per-minute procedure rollup, so a memory spike names what ran (SC-1689) ([4e2b45e](https://github.com/MGrin/scani-oss/commit/4e2b45e99a1b771bd15090f4a345e3e907c00733))
* **api:** a public REST API at /api/v1 over the agent token model (SC-1648) ([ab3dee3](https://github.com/MGrin/scani-oss/commit/ab3dee3cbee205072e60b9e58f4e99baaad5981e))
* **api:** agent write tools, each logged and undoable (SC-1617) ([b2e0924](https://github.com/MGrin/scani-oss/commit/b2e09240f4606a4038039dca3d87266ceca47359))
* **api:** log every agent call and ship a Scani skill (SC-1618) ([b03d01a](https://github.com/MGrin/scani-oss/commit/b03d01a446aadddd104436f44c03ec96b30c95a0))
* **api:** OAuth sign-in for AI clients connecting to /mcp (SC-1615) ([249d0c8](https://github.com/MGrin/scani-oss/commit/249d0c8c23eb7e84ea826a3c67c48d57da7a1e31))
* **api:** portfolio analysis and suggestion tools over MCP (SC-1616) ([d49ce6b](https://github.com/MGrin/scani-oss/commit/d49ce6b5470a053a762130ee94ef23be1c0432ba))
* **api:** read-only MCP endpoint with personal access tokens (SC-1614) ([b2a884a](https://github.com/MGrin/scani-oss/commit/b2a884a09bdfdc368cc541a4b345c9b5a28ce43d))
* **app:** /transactions filters the way Bills does (SC-1652) ([f601cc4](https://github.com/MGrin/scani-oss/commit/f601cc4224bb0cf2e3a21d3a2f4d1fc6025a4a2f))
* **app:** Home tiles and Settings areas (SC-1669, SC-1670) ([44ef969](https://github.com/MGrin/scani-oss/commit/44ef969009699d003540aceda28a7a556154a2bf))
* **app:** Returns shows its last figures, dated, while history rebuilds (SC-1694) ([33460a6](https://github.com/MGrin/scani-oss/commit/33460a6e4eecdf1bcfa3e95d64fa3fe8b355e7fa))
* **app:** the Home chart peek shows details for the chosen chart (SC-1692) ([a386815](https://github.com/MGrin/scani-oss/commit/a38681594a22089fb66f0215f8b0689fb074b3c1))
* **assets:** property and vehicle as valued assets (SC-1643) ([2753735](https://github.com/MGrin/scani-oss/commit/2753735ff96a561a6c222bac111cbc61a3502d70))
* **auth:** two-factor sign-in and passkeys (SC-1646) ([b513c5d](https://github.com/MGrin/scani-oss/commit/b513c5d2352c2a2ebaf83b74f1deba6987a40a18))
* **backup:** full account backup and restore, and YNAB, Actual and Mint import (SC-1649) ([1828d0d](https://github.com/MGrin/scani-oss/commit/1828d0d7e21d0457f83d3d1a013e1c49f567b8b6))
* **bitget:** read unified trading accounts through the V3 API (SC-1576) ([f77961a](https://github.com/MGrin/scani-oss/commit/f77961ade56f478d73310e19b517c66fd88fa630))
* **feeds:** the engine writes the holdings cache, and balances at a past instant come from it (foundation A5) ([ad151ef](https://github.com/MGrin/scani-oss/commit/ad151ef6828d75788abd2c4b87321400ea913cd5))
* Helius getTransactionsForAddress (SC-1578) + OpenAI Responses API (SC-1581) ([29bcc64](https://github.com/MGrin/scani-oss/commit/29bcc64f9e69743f3ab651441e9ef2b3bdab44dc))
* **holdings:** hand-valued holdings take money, not units (SC-1596) ([a4b4177](https://github.com/MGrin/scani-oss/commit/a4b41771c076f49dd9962be2e1755249754b48a5))
* **household:** household sharing, view-only (SC-1647) ([47689ba](https://github.com/MGrin/scani-oss/commit/47689bad6f7783985f29beb25b35192bcce6040f))
* **income:** received investment income on Home, IBKR dividends and their withholding (SC-1644) ([8b5fd81](https://github.com/MGrin/scani-oss/commit/8b5fd81f8f3676d173dc3893473230d363d0ba9d))
* **jobs:** run the scheduled jobs as six grouped schedules (SC-1688) ([2a8b4ec](https://github.com/MGrin/scani-oss/commit/2a8b4ec113043588d5e61077df91b0363449426c))
* learned categories — a pick teaches the ledger (SC-1695, PR 1) ([e437a32](https://github.com/MGrin/scani-oss/commit/e437a320d8d07b174f6d0c285ae7ae7d2a9f2cd0))
* **liabilities:** loans and cards with terms, payoff and what they owe (SC-1640) ([0f61795](https://github.com/MGrin/scani-oss/commit/0f61795ed94256c15fe70fcc6bf336e0e8e98ada))
* money in transit counts until it lands, and asks once (SC-1675, SC-1680) ([da1e24f](https://github.com/MGrin/scani-oss/commit/da1e24f01006e8d93a5dfbd43c8bee84c04e1aab))
* **outbox:** the outbox writer, dispatcher and worker loop (SC-1609) ([96b7b0b](https://github.com/MGrin/scani-oss/commit/96b7b0b4469e558160a7e3a39da3d4e78dc6acd4))
* **portfolio:** gains by account wrapper (SC-1645) ([a83bd01](https://github.com/MGrin/scani-oss/commit/a83bd01498a51a1cfc17c6804ce74c3f3994f837))
* **pricing:** each price run reports its cache writes, so SC-1610's writes per day split by trigger (SC- ([261462b](https://github.com/MGrin/scani-oss/commit/261462b0721a7e2bdfc3d01339a19d8173d9144e))
* **pricing:** one price writer and one reader for live and history; a day's price is its close (foundation A3) ([2bd3d09](https://github.com/MGrin/scani-oss/commit/2bd3d09c5c35068447d9626eeb182ee104aafb2a))
* **pricing:** price the crypto open apps show every 15 minutes (SC-1602) ([220c91c](https://github.com/MGrin/scani-oss/commit/220c91cdaddaa066a5fc5059b085ea168467ed05))
* **pricing:** stocks by exchange hours, FX once a day (SC-1603) ([118539b](https://github.com/MGrin/scani-oss/commit/118539bb8c484dbcd399e21c1b254a39307c494d))
* **realtime:** silent writers tell the open app; a portfolio event refreshes the chart (SC-1600) ([488c5de](https://github.com/MGrin/scani-oss/commit/488c5de9acb192681b507ded5af369bf1e600298))
* **review:** ask "was this the transfer?" when an untracked answer's money arrives (SC-1696) ([a4647da](https://github.com/MGrin/scani-oss/commit/a4647da55c82a32d8d9aaf5aa56e9d0d39f98024))
* **transfers:** money that left can be split across several destinations (SC-1665) ([9e5329a](https://github.com/MGrin/scani-oss/commit/9e5329a6b95542c122b418b99e027a8931cbdf18))
* **transit:** answer each destination of a split on its own (SC-1684) ([66ed8ae](https://github.com/MGrin/scani-oss/commit/66ed8ae35e22cdf3fe1957727548210a655c2a75))
* **v3:** on a phone the header and tab bar slide away on scroll down and return on scroll up (SC-1631) ([d005af0](https://github.com/MGrin/scani-oss/commit/d005af0a291000cd0623f740c77ce2fd52367b7b))


### Bug Fixes

* **airwallex:** pin x-api-version on every request (SC-1572) ([59e101b](https://github.com/MGrin/scani-oss/commit/59e101b7e97a599b3f0349bbc78af38bf32b5f4f))
* **api:** listen on HOST, and deploy on :: (SC-1674) ([91d171a](https://github.com/MGrin/scani-oss/commit/91d171a975b8e716bffeba362874060719c07a9a))
* **api:** Returns runs off the event loop, so opening Home no longer freezes the API (SC-1671) ([6fe4a84](https://github.com/MGrin/scani-oss/commit/6fe4a84474cfca1d9a0266f9f42be4ede53a5f09))
* **app:** drop CSP eval refusals raised by injected code from frontend Sentry (SC-1630) ([68e1dab](https://github.com/MGrin/scani-oss/commit/68e1daba9a9f8d3584dbab52aa59e34a6c9c689a))
* **app:** expected income rows wrap their date instead of cutting it (SC-1697) ([2942721](https://github.com/MGrin/scani-oss/commit/2942721631fc088a6f6fb710810c1a0f7132e18c))
* **app:** Home's hero keeps all three charts, and its peek names the chosen one (SC-1690) ([1bb5bed](https://github.com/MGrin/scani-oss/commit/1bb5bed2f07958f9c143dd168bba7ea3f92ff834))
* **app:** refetch on focus and reconnect, retry toasts, cross-tab currency, ticking times (SC-1599) ([f8824ef](https://github.com/MGrin/scani-oss/commit/f8824ef0821356c525b95876e98df44142acdfd5))
* **app:** the property form at /valued-asset, out of the hashed-asset prefix (SC-1698) ([a2b8309](https://github.com/MGrin/scani-oss/commit/a2b83092230469b240635e2158a4fb8de211a7a7))
* **app:** Upcoming bills shows loading and error states, not "Nothing due" (SC-1667) ([aeb1983](https://github.com/MGrin/scani-oss/commit/aeb1983ce00d7684e8d7da2f56f2a9c82e9a0e76))
* **bitstamp:** read balances from account_balances, not the deprecated balance endpoint (SC-1574) ([5862f9f](https://github.com/MGrin/scani-oss/commit/5862f9f27ca415550ace918d36e606118a4a2b5e))
* brand sheet reads the served build; migrate prints one line on refusal (SC-1588, SC-1585) ([fb448f9](https://github.com/MGrin/scani-oss/commit/fb448f97372db5f1529c5021553956e1b281d966))
* **bybit:** an unlisted transaction-log type is named, never dropped silently (SC-1591) ([95a1985](https://github.com/MGrin/scani-oss/commit/95a1985a1f2d144c66d09000adc017e7a9422e28))
* **cloud:** Yahoo for Scani's keys only (SC-1586); KuCoin transfer txids (SC-1584) ([bdcaf61](https://github.com/MGrin/scani-oss/commit/bdcaf616d5eb1753d214b61ca995077d40532789))
* **cost-basis:** exclude debt from total cost basis (SC-1664) ([39ac251](https://github.com/MGrin/scani-oss/commit/39ac2516f9c76815ff36cb3327ff9cddd5681271))
* **cost-basis:** walk realized_pnl and correction rows by their sign (SC-1563) ([094202b](https://github.com/MGrin/scani-oss/commit/094202b64794fbf83d3908469e2f28669f0535c4))
* Date-aware toMatchObject (SC-1568) + retired schedule occurrence no-op (SC-1567) ([66dfc73](https://github.com/MGrin/scani-oss/commit/66dfc73df012c1090f452423f8c4dd23821bf026))
* **db:** an advisory lock whose connection dies is reported lost, never crashes (SC-1613) ([569bf56](https://github.com/MGrin/scani-oss/commit/569bf56fdf8bb253537f180007fc8f208a2a0ba9))
* **feeds:** a refresh writes what its source's sync writes for an unchanged balance (SC-1601) ([206c580](https://github.com/MGrin/scani-oss/commit/206c5808179ba451053621e191db13af4b667be2))
* **feeds:** revalue once more a holding whose balance moved mid-run (SC-1620) ([9aea8b9](https://github.com/MGrin/scani-oss/commit/9aea8b9ced4f476a26f6a334959539e546226a4d))
* **feeds:** the price run revalues hidden holdings too (SC-1676) ([11d9543](https://github.com/MGrin/scani-oss/commit/11d9543493e5765e8e39c9a587b23a178aaf1b3c))
* **gate:** read the ledger from /spot/account_book and its millisecond times (SC-1577) ([0ae9022](https://github.com/MGrin/scani-oss/commit/0ae902225390932fef7891b7b3fce7b79d6bd6ac))
* **home:** one card contract for loading, error, absent and stale (SC-1668) ([6913d76](https://github.com/MGrin/scani-oss/commit/6913d76b89d42bc8b21e7a08f5ad4db4f2a09b7a))
* **liabilities:** currency by value, user's date, terms error, schedule table (SC-1672) ([6139ae9](https://github.com/MGrin/scani-oss/commit/6139ae958b372ffb7f19d8f1e9c2dc2253e1401f))
* **providers:** Jupiter on api.jup.ag, TON on toncenter v3 (SC-1579, SC-1580) ([1687499](https://github.com/MGrin/scani-oss/commit/168749921329c21197e0531cf984ed20fa17ac6b))
* **providers:** the IBKR paid-by pattern parses a run of spaces once (SC-1698) ([ca290fd](https://github.com/MGrin/scani-oss/commit/ca290fdeb04eb0d063d7e04fa7c377f62930ab22))
* **pwa:** apply the top clearance once, by whatever is topmost (SC-1597) ([b6475a5](https://github.com/MGrin/scani-oss/commit/b6475a565169abd58491ada089a809865fdf7c61))
* **queue:** an idle worker lets Postgres sleep, on BullMQ 6.3.12 (SC-1677) ([756231f](https://github.com/MGrin/scani-oss/commit/756231fd3240661f4c945f6fd6146923740e3e71))
* **returns:** drift rows follow the engine, not a linear ramp (SC-1637) ([64705e6](https://github.com/MGrin/scani-oss/commit/64705e6823c5707a6957972e1cc2158d26624f62))
* **rollup:** floor on each holding's true lowest reading (SC-1551) ([d392adc](https://github.com/MGrin/scani-oss/commit/d392adc0680390c3893cff391689c270faa13b32))
* **sync:** a refused exchange key asks its owner to reconnect, and the alert says why (SC-1686) ([6fb6c38](https://github.com/MGrin/scani-oss/commit/6fb6c38a0206d9c5904bc8210fb5b27a39781380))
* **v3:** a tighter top in the installed iOS app, with the blur clearance measured on iOS 27 (SC-1632) ([4feccdd](https://github.com/MGrin/scani-oss/commit/4feccdd11aa149427acd1efafc67ccde7cdcf726))
* **wise:** call Wise's global 2026Q4 version instead of legacy paths (SC-1573) ([15ac899](https://github.com/MGrin/scani-oss/commit/15ac8998662f2faf1d51c04f9bc8138f0fb2f61f))
* **worker:** a backfill blocked by a held rollup lock waits behind the holder (SC-1595) ([91ecafc](https://github.com/MGrin/scani-oss/commit/91ecafc3bb3635d5042d0ead9aa21ca48e72431f))
* **worker:** a lock-held retry keeps the width it was asked for (SC-1607) ([ca1482d](https://github.com/MGrin/scani-oss/commit/ca1482d016122838f77f35fe2aa08357d2c55f38))
* **worker:** a lock-held retry never lands on an active job (SC-1592) ([2180a65](https://github.com/MGrin/scani-oss/commit/2180a65420f4a5884153ef79f7264f62b2249f69))
* **worker:** the stale-sync probe judges idle users on their six-hour cadence (SC-1629) ([4808aba](https://github.com/MGrin/scani-oss/commit/4808aba92e7b7f8c2f684fb64a11371f15cbbc6e))


### Performance Improvements

* **jobs:** fewer Neon wakes: reminder on :02, stalled check off while idle (SC-1611) ([da55b67](https://github.com/MGrin/scani-oss/commit/da55b67b7c7555169bd732259860ef3d12517d4b))
* **tests:** make the slow non-feeds tests cheaper, no budget raised (SC-1593) ([41ab7b8](https://github.com/MGrin/scani-oss/commit/41ab7b81646ed330654eaeb88c61a0acd57045c2))

## [0.53.0](https://github.com/MGrin/scani-oss/compare/v0.52.2...v0.53.0) (2026-10-05)


### Features

* **history:** a fee-rows cohort for the SC-1561 recompute ([4faae88](https://github.com/MGrin/scani-oss/commit/4faae8860dfc20f8820ccd8807552e54df24a24e))
* **pricing:** one writer for prices, and a base that is a token (foundation A3 PR-2) ([fa646e2](https://github.com/MGrin/scani-oss/commit/fa646e2cc006e6c22fbbf018094b8a3b83d7b4e3))
* **shadow:** the engine reads prices, and the shadow measures it (foundation A3 PR-1) ([9cebfac](https://github.com/MGrin/scani-oss/commit/9cebfacfd020bd4ecbb97712a03590fa58a1687d))


### Bug Fixes

* **cost-basis:** fee rows leave the pool they paid from (SC-1561) ([ad8370a](https://github.com/MGrin/scani-oss/commit/ad8370a4064b8085653cc3a56788d57414f6a1e0))
* **fx:** full fiat precision, and one currency history backfill (foundation A3 PR-4) ([26fa001](https://github.com/MGrin/scani-oss/commit/26fa0012039fdc73599af55b936ae4c633ab9378))
* **holdings:** a balance shows a holding the sweep hid again (SC-1557) ([2491deb](https://github.com/MGrin/scani-oss/commit/2491deb6a69e75fba26cd2b54818358ba64941c3))
* **holdings:** a concurrent edit of one holding no longer mis-sizes the next (SC-1525) ([99bcc08](https://github.com/MGrin/scani-oss/commit/99bcc0850b35e5cfb14c09e1b76edfcd7f10372b))
* **pricing:** the hourly price run always fetches (foundation A3 PR-3) ([d7a7a56](https://github.com/MGrin/scani-oss/commit/d7a7a56515d59cd73a9d1fffc510107f14ab8570))
* **pwa:** a service-worker signal offers the update only when the host serves another build (SC-1562) ([5ae5b2b](https://github.com/MGrin/scani-oss/commit/5ae5b2ba108f6f91304757647b469a48a3e899d2))
* **returns:** key the drift memo on the holdings asked, not only the ledger map (SC-1553) ([e5efeb5](https://github.com/MGrin/scani-oss/commit/e5efeb59e9f53123e5bc47549359b3d6d6292551))
* **rollup:** a sweep-hidden holding is costed from its ledger and stored with rows of its own (SC-1546) ([a7cc20c](https://github.com/MGrin/scani-oss/commit/a7cc20c92f491da288bcae67b8b5f9adc52ba842))
* **worker:** the deletion purge skips its own running job instead of warning twice (SC-1560) ([8614175](https://github.com/MGrin/scani-oss/commit/8614175d70019dff5c3706e577f2928fca1e0ff6))

### Before you upgrade

* **New outbound host:** exchange rates now come from `api.frankfurter.dev` (the old `api.frankfurter.app` only redirects there). If your install restricts outbound traffic, allow it first. No new key or environment variable.
* **Migration `20261004084212` can stop this upgrade:** it adds a check that every stored price in `token_prices` is a positive plain decimal. If any stored row is zero, negative or written another way, the migrate step fails with `23514` naming `token_prices_price_positive_decimal_chk`. Nothing is applied and the new version does not start. Run the check in the [upgrade guide](https://docs.scani.xyz/self-hosting/tier1/upgrades/#0530) first; if it is not `0`, back up `token_prices` with `pg_dump` and delete those rows as the guide shows.

## [0.52.2](https://github.com/MGrin/scani-oss/compare/v0.52.1...v0.52.2) (2026-10-04)


### Bug Fixes

* **account:** deleting an account clears its id from cloud usage rows ([21f9b30](https://github.com/MGrin/scani-oss/commit/21f9b30cdb04cd3f7429ea48e285662ad1e92cef))
* **jobs:** a finished deletion job removes itself, and a gone import target ends the import ([9765ca8](https://github.com/MGrin/scani-oss/commit/9765ca88dcf6d1a4b45240dae561d4e2272e5c89))
* **worker:** a refused request ends the job and is not dead-lettered ([9c31c1f](https://github.com/MGrin/scani-oss/commit/9c31c1f406491dba0604ef1bb39945440ea3091b))
* **worker:** a row the queue refuses to remove no longer stops the dead-letter probe ([9d9ef7b](https://github.com/MGrin/scani-oss/commit/9d9ef7b46dfbdab9d393b7f09c1515a7b25d1c63))
* **worker:** alert on each new dead letter, and expire old ones ([989ea70](https://github.com/MGrin/scani-oss/commit/989ea704add4e365338f10edce26fcfab774d1e0))
* **worker:** end a manual entry naming a gone institution or user without a dead letter ([b19fbe1](https://github.com/MGrin/scani-oss/commit/b19fbe117412e584667b8920751604036546ef00))

## [0.52.1](https://github.com/MGrin/scani-oss/compare/v0.52.0...v0.52.1) (2026-10-03)


### Bug Fixes

* **deletion:** clear a deleted account's dead-lettered jobs ([75deca5](https://github.com/MGrin/scani-oss/commit/75deca5c61a900abdd42d7786867dc4e870e1434))
* **integrations:** reconnect re-activates the disconnected credential ([ec0773f](https://github.com/MGrin/scani-oss/commit/ec0773fa5bc229331deb6d91b2ab18cf7d58e7e2))
* **pricing:** the nearest reading at or before T wins ([b3fb839](https://github.com/MGrin/scani-oss/commit/b3fb839d31b20910738d79639d0aa08977fd0277))
* **self-host:** realtime connects, and a finished job reads as finished ([145efb9](https://github.com/MGrin/scani-oss/commit/145efb98e1c54e06a7c9e4b15981c2e4f688b197))

## [0.52.0](https://github.com/MGrin/scani-oss/compare/v0.51.2...v0.52.0) (2026-10-03)


### Features

* **app:** imports, balance syncs and manual edits share one ledger write path ([19a2ee9](https://github.com/MGrin/scani-oss/commit/19a2ee9eb7b07d3ebee7de2ad7be94370d42a783))

## [0.51.2](https://github.com/MGrin/scani-oss/compare/v0.51.1...v0.51.2) (2026-10-03)


### Bug Fixes

* **app:** new-user journey fixes for money out, dates, sign-in and offline ([9f0d464](https://github.com/MGrin/scani-oss/commit/9f0d464e5aa956fcf466701b6a3d67de4f7e19ec))
* Solana tokens resolve by mint, the installer explains a taken port, and the demo opens on a complete portfolio ([740e34f](https://github.com/MGrin/scani-oss/commit/740e34fb97cca296745081ae3e9a35e99a799593))

## [0.51.1](https://github.com/MGrin/scani-oss/compare/v0.51.0...v0.51.1) (2026-10-03)


### Bug Fixes

* **self-host:** sign-in works on the published image ([cb59263](https://github.com/MGrin/scani-oss/commit/cb5926328ac33499be1858bc772fd89968ac1f2d))

## [0.51.0](https://github.com/MGrin/scani-oss/compare/v0.50.0...v0.51.0) (2026-10-03)


### Features

* **api:** sign-in guard on session create; extract /health/deep checks (SC-1471) ([19992a1](https://github.com/MGrin/scani-oss/commit/19992a1b46b53f4801701a781a84240038309b6c))
* **app:** trade settlements, margin debt, and a new ledger foundation ([92ef33b](https://github.com/MGrin/scani-oss/commit/92ef33b0feb1db14bc295b1fff99faa5d449ac23))


### Bug Fixes

* **auth:** a failing sign-in guard is logged and sent to Sentry (SC-1471) ([7254540](https://github.com/MGrin/scani-oss/commit/72545408889a24482f05f3009b7d4fe86f5cc59c))
* **email:** trim the unsubscribe base URL without a backtracking regex ([93ea5ab](https://github.com/MGrin/scani-oss/commit/93ea5abbad5fa9f505d68b7b7fc0b9cb147e2ef6))
* exempt the test preload's own variable from docs:check, and keep a private-only test out ([a438fc7](https://github.com/MGrin/scani-oss/commit/a438fc7efa1233518c9e1e7fb44d0cb182e6746a))
* **release:** public images name the release they were published as (SC-1484) ([e518f69](https://github.com/MGrin/scani-oss/commit/e518f692c1feed5cf00507529154e1d324390ee1))

## [0.50.0](https://github.com/MGrin/scani-oss/compare/v0.49.0...v0.50.0) (2026-09-30)


### ⚠ BREAKING CHANGES

* **app:** the Forecast view and Home's runway line are removed. The upgrade drops the six saved spending-estimate columns on users, and merges Cloud console users into app users. Back up before upgrading.

### Features

* **app:** returns for real portfolios, bill groups and one account ([34dfdde](https://github.com/MGrin/scani-oss/commit/34dfddef80d283dfe6bc747b3b0762463395a561))


### Bug Fixes

* **data-provider:** wire the console session to the api, keep the image CSP telemetry-free ([fa5bcae](https://github.com/MGrin/scani-oss/commit/fa5bcae62b64eb218e3dbaf24593fd5f289c5304))
* **e2e:** measure tap targets after animations settle, within one layout unit ([ff077ef](https://github.com/MGrin/scani-oss/commit/ff077efe499ae8089daf89016365bb67ed90090d))

## [0.49.0](https://github.com/MGrin/scani-oss/compare/v0.48.0...v0.49.0) (2026-09-27)


### Features

* **app:** update self-hosted portfolio, security and processing ([238c3b1](https://github.com/MGrin/scani-oss/commit/238c3b167465b39a6fa4fb75762d2e047c7227c7))


### Bug Fixes

* **returns:** preserve benchmark funding before chart sampling ([b251beb](https://github.com/MGrin/scani-oss/commit/b251beba83662e4306c3cc52825c6485881cd865))

## [0.48.0](https://github.com/MGrin/scani-oss/compare/v0.47.1...v0.48.0) (2026-09-27)


### Features

* **self-host:** keep Tier 2 data local and bundle SeaweedFS ([eddbc7d](https://github.com/MGrin/scani-oss/commit/eddbc7d9140848abb65a14b0aa39c61be76bb7b6))

## [0.47.1](https://github.com/MGrin/scani-oss/compare/v0.47.0...v0.47.1) (2026-09-27)


### Bug Fixes

* harden ownership uploads logging and job admission ([37016c9](https://github.com/MGrin/scani-oss/commit/37016c9152445f7387c46038f28da01b575c032e))

## [0.47.0](https://github.com/MGrin/scani-oss/compare/v0.46.0...v0.47.0) (2026-09-25)


### Features

* **ai:** cap AI spend per user per day and across everyone per hour (SC-1265) ([fe27382](https://github.com/MGrin/scani-oss/commit/fe27382c4770f124b33c5b62848d6f740f70305a))
* **api:** /health reports whether the request came through Cloudflare (SC-1264) ([c983710](https://github.com/MGrin/scani-oss/commit/c9837103798eafa27ad1c77af785e5a54a78db4e))
* **api:** an api can refuse requests that went round Cloudflare (SC-1264) ([47b601e](https://github.com/MGrin/scani-oss/commit/47b601e440e9507b142b4e151c2440aae10bae9f))
* **api:** the returns answer carries what BTC and the S&P 500 did (SC-464) ([750b365](https://github.com/MGrin/scani-oss/commit/750b36511baa829875973b20cd285e6ffc0d629a))
* **app:** account and institution detail show their own returns (SC-1159) ([95cf19a](https://github.com/MGrin/scani-oss/commit/95cf19a6f11747f4ae712d660f0852a217d39d9d))
* **app:** Home shows how the portfolio did, time- and money-weighted (SC-1159) ([6cac008](https://github.com/MGrin/scani-oss/commit/6cac008eeb677b3d2618f43d171cd4881dd7b26a))
* **app:** show suggested recurring payments on Recurring (SC-674) ([b0abb55](https://github.com/MGrin/scani-oss/commit/b0abb556939d5ddae0869531299518bdb3e2c577))
* **app:** the returns card compares against Bitcoin and the S&P 500 (SC-464) ([007070c](https://github.com/MGrin/scani-oss/commit/007070cb7f2d033ab41d3e8b7071ea1e591a1b02))
* **app:** the returns card splits out what exchange rates did (SC-1159) ([9219885](https://github.com/MGrin/scani-oss/commit/9219885e2d9abf5d58ff8b83d257cd95a8b69194))
* **auth:** a Cloudflare Turnstile check before sign-in or contact mail goes out (SC-1266) ([57566f4](https://github.com/MGrin/scani-oss/commit/57566f4bc8187ef182d20c85d356532a662b33be))
* **auth:** the Turnstile widget on sign-in, and the CSP it needs (SC-1266) ([8624665](https://github.com/MGrin/scani-oss/commit/86246653629888103cced9e13eaf440b89da11ac))
* **domain:** benchmark price history for BTC and the S&P 500 (SC-464) ([ade3d0c](https://github.com/MGrin/scani-oss/commit/ade3d0c6daf0c473e20e72982be34577ae64fc6b))
* **domain:** delete a cloud-console account and its API keys (SC-1263) ([81734d2](https://github.com/MGrin/scani-oss/commit/81734d2cccfe088881dc558994a72133d9a256d5))
* **domain:** delete an account, not only its data (SC-1260) ([a12bd34](https://github.com/MGrin/scani-oss/commit/a12bd34e99949a66b0163a28c9c7e357052e8882))
* **forecast:** port SC-1068's two-state verdict to the mirror (SC-1214) ([edfcbc8](https://github.com/MGrin/scani-oss/commit/edfcbc85f4dce1ba2341eb1f5857b9b4a1eb59d6))
* **payments:** suggest recurring payments nobody recorded (SC-674) ([a25cd80](https://github.com/MGrin/scani-oss/commit/a25cd800097a3d57b32e2770c37e1942299fbb38))
* **pdf:** set Traditional Chinese names instead of marking them (SC-785) ([59c8177](https://github.com/MGrin/scani-oss/commit/59c8177b458984ec098a96ee185336f0fdaed015))
* the returns card compares against US inflation (SC-1255) ([ac264cb](https://github.com/MGrin/scani-oss/commit/ac264cbf7fe0f73fdb5686e11ec2912733ecda5f))
* **worker:** the watchdog keeps a memory history on the persistent volume (SC-1269) ([3293fa9](https://github.com/MGrin/scani-oss/commit/3293fa983211f37374aadfdabe95c39c6fcad725))


### Bug Fixes

* **ai:** charge the AI budget per provider attempt, not per call (SC-1265) ([00c2db5](https://github.com/MGrin/scani-oss/commit/00c2db54e74c0043a60b8600ab842b97580b9e60))
* **api:** a hand-typed holding is not flagged for having no coverage row (SC-1252) ([92e9858](https://github.com/MGrin/scani-oss/commit/92e985845eff9079b902226ef5cf27c074f5cf3a))
* **api:** an hourly cap on codes and links sent to new addresses (SC-1260) ([f45fda2](https://github.com/MGrin/scani-oss/commit/f45fda2a3597d2e96959266d7f400e924219cbd9))
* **api:** cap exports, upload bytes and client error reports per caller (SC-1267) ([7d35827](https://github.com/MGrin/scani-oss/commit/7d358271de4a77ae231d859470f168ee9093c6d5))
* **api:** three hardening items from the attack audit (SC-1288) ([b699269](https://github.com/MGrin/scani-oss/commit/b69926922bf3e2ab2723eb05b5cbf8d1cc969229))
* **app:** a currency holding does not offer Mark as scam (SC-1251) ([2bdd270](https://github.com/MGrin/scani-oss/commit/2bdd270aecee65594003bf535cd48c3673c85e35))
* **app:** a finished import no longer reads as waiting on you until reload (SC-1275) ([2dccde8](https://github.com/MGrin/scani-oss/commit/2dccde878e674838bfa30f3a4ffaaf667bbcdfc3))
* **app:** a newcomer's first account is asked for, not searched for (SC-1249) ([2a62d75](https://github.com/MGrin/scani-oss/commit/2a62d7580afbaae1bc0143729b20c3375368b5f8))
* **app:** choosing an institution keeps the new account being typed in (SC-1250) ([46cf66b](https://github.com/MGrin/scani-oss/commit/46cf66b858d592566545038a04e4c08390dbfd48))
* **app:** Home's history starts at the first holding (SC-1248) ([5f5e862](https://github.com/MGrin/scani-oss/commit/5f5e862ab6cbc685f16ac539a4006554ec97076e))
* **app:** the comparison caption says inflation is prices, not a holding (SC-1255) ([e8e63d5](https://github.com/MGrin/scani-oss/commit/e8e63d54e554481958e6f7a1b2222c45230bcf19))
* **app:** the job row catch-up poll stops after 30 tries (SC-1275) ([0584b6d](https://github.com/MGrin/scani-oss/commit/0584b6dd6d732f0ed529d83813f379d940ff97da))
* **app:** the movement form shows the current balance as the holdings table does (SC-1253) ([ab550b9](https://github.com/MGrin/scani-oss/commit/ab550b99fd2f6910f756b202cef90626a9ab8030))
* **app:** the net-worth axis names each tick differently (SC-1247) ([a1f41e3](https://github.com/MGrin/scani-oss/commit/a1f41e3fe6296dd8be43523f979a2bb86cb67eb7))
* **app:** the picker no longer offers to create a name it already lists (SC-1274) ([9d32ede](https://github.com/MGrin/scani-oss/commit/9d32ede98d8e910d3b462fb7d0b9dbc8dfe1d9a2))
* **app:** the S&P 500 line says it is price only (SC-464) ([fd978ea](https://github.com/MGrin/scani-oss/commit/fd978ea89e11eb16fb3a6b4805ba26d9e0d43b1a))
* **compose:** pull MinIO from pgsty now that quay.io/minio answers 401 ([4afaec3](https://github.com/MGrin/scani-oss/commit/4afaec3f9785af49336ef9e82a51d0b58a1a485b))
* **data-provider:** cap the cloud console's sign-in and OTP sends (SC-1260) ([fe7da81](https://github.com/MGrin/scani-oss/commit/fe7da812847821e3d141156756bf28a4ab206ab6))
* **data-provider:** the API reference lists only what a customer key can call ([0129610](https://github.com/MGrin/scani-oss/commit/0129610d2952be76c17a03dbc54a89e0b2c2c404))
* **db:** declare the two SC-1285 token indexes the drift check now sees (SC-946) ([e377396](https://github.com/MGrin/scani-oss/commit/e377396620221fae4dca31c4d46c2727fd97984b))
* **dev-stack:** every published port binds 127.0.0.1 (SC-1299) ([bba0a51](https://github.com/MGrin/scani-oss/commit/bba0a51a02a08a1ac49773cbc5242b6748795db7))
* **domain:** a flow is valued at the instant its day's balance is (SC-1254) ([9cdb2f9](https://github.com/MGrin/scani-oss/commit/9cdb2f984b11416d3d4df3f55766c85539593419))
* **domain:** write the recurrence key separator as \x00, not a literal NUL (SC-674) ([0c247f5](https://github.com/MGrin/scani-oss/commit/0c247f52395e97ae28db69b1a55ca95b74f5f8b1))
* **email:** no mail is sent to a throwaway inbox (SC-1260) ([e9a4f95](https://github.com/MGrin/scani-oss/commit/e9a4f95384e8bfcbb21a6c95d4310b3ed7bb95d6))
* **email:** read an address's domain without a polynomial regex (SC-1260) ([d5ee1fa](https://github.com/MGrin/scani-oss/commit/d5ee1fa568e876b5db3c7cdaef92ba9a62c0a8d5))
* **email:** strip spaces before a trailing &gt; when reading a domain (SC-1260) ([53cc241](https://github.com/MGrin/scani-oss/commit/53cc2414fc22f7221e4f6972efaabf9f2bf48174))
* **file-import:** decide day/month order per column, never by new Date() (SC-1291) ([e48e326](https://github.com/MGrin/scani-oss/commit/e48e326b6ff33a5b2a779d516d43f9da52bbee8b))
* **file-import:** fold every apostrophe in a QIF date, not only the first (SC-1291) ([bbcfafb](https://github.com/MGrin/scani-oss/commit/bbcfafb00ddc3768bae0a197992d681b0ca00391))
* **groups:** bulk assign checks that every group is the caller's (SC-1286) ([70c56e7](https://github.com/MGrin/scani-oss/commit/70c56e7f1077c48daf14527a39d9d9d56c161b18))
* **inflation:** BLS is in the admin catalog, and the benchmark test seeds its own span (SC-1255) ([3bce92a](https://github.com/MGrin/scani-oss/commit/3bce92a541d001ec5a4a9bd450803b2a208a09b2))
* let the Turnstile token through CORS, and fail open when the check cannot load (SC-1266) ([50acdc9](https://github.com/MGrin/scani-oss/commit/50acdc98ac6dd90247ff909716283891d1120c01))
* **payments:** settling an occurrence checks the linked transaction is yours (SC-1287) ([ddb62d1](https://github.com/MGrin/scani-oss/commit/ddb62d1a7ef6aa80ca8b6e792fc9651d0eb40b02))
* **pwa:** Update hands the page to the waiting worker in one press ([acb1a84](https://github.com/MGrin/scani-oss/commit/acb1a84555d5979c999410e770dd1a022903ff56))
* **rate-limiter:** on Fly, per-IP limits key on fly-client-ip alone (SC-1262) ([99df28b](https://github.com/MGrin/scani-oss/commit/99df28bfdccdacb8e29d5fead2d1809ae118d05e))
* **tokens:** a custom token is private to the user who created it (SC-1285) ([215c7a8](https://github.com/MGrin/scani-oss/commit/215c7a8c8b987b118e70f3621d2c826f6e72578c))
* **tokens:** delete-all-data severs a custom token's owner (SC-1285) ([f06949b](https://github.com/MGrin/scani-oss/commit/f06949b9f0f71d8b6dab36ae7fb1949a4b5de089))
* **wallets:** bound how much one wallet import may read (SC-1271) ([bb88380](https://github.com/MGrin/scani-oss/commit/bb88380012975df1b1b2aeb78aa938a37fb3d422))
* **worker:** a liveness probe that never arms says so (SC-1269) ([56cc3c3](https://github.com/MGrin/scani-oss/commit/56cc3c3bce20574554f87091471d22579945aca0))
* **worker:** read only the observations each backfill chunk uses (SC-1283) ([2dc8fda](https://github.com/MGrin/scani-oss/commit/2dc8fda4dd072b087b712d1af64fc47c37b19d52))
* **worker:** stop the history backfill from loading every token's prices (SC-1283) ([5d065e3](https://github.com/MGrin/scani-oss/commit/5d065e303d17a91a6fabfca64e445765bc60aed2))
* **worker:** stop the worker before the VM runs out of memory (SC-1269) ([2618be0](https://github.com/MGrin/scani-oss/commit/2618be05ba22b9fb5d2b939e99ad02addc1d360e))
* **worker:** the watchdog also stops a worker whose Redis stops answering (SC-1269) ([73412c1](https://github.com/MGrin/scani-oss/commit/73412c1d3bd310c4706ce47144a8a828c8051de2))
* **app:** X-Robots-Tag offers the root document and nothing else (SC-1111) ([8a318d7](https://github.com/MGrin/scani-oss/commit/8a318d760f1c163ad9d8b613cf68ece3fb5e73a2))
* **app:** a group of only inactive holdings headlines their value, not zero (SC-1128) ([3a56b91](https://github.com/MGrin/scani-oss/commit/3a56b915264da6e90bddede2c981477ca74937ef))
* **app:** the published frontend image names the commit it was built from (SC-1208, SC-1187) ([6b26302](https://github.com/MGrin/scani-oss/commit/6b26302ce7a804fecbb02531c08d1e7778ced2f7))
* **app:** v3 says "in 12m" for a future time instead of "-12m ago" (SC-1047) ([15727d5](https://github.com/MGrin/scani-oss/commit/15727d50266803dfc0db0bf1958936937e726426))
* **db:** declare the 12 hand-made indexes and compare indexes in schema-drift (SC-946) ([f487cd1](https://github.com/MGrin/scani-oss/commit/f487cd1c0bec4bfa42c981197dc20edf68d60d9f))
* **i18n:** the vault's "counting toward" heading agrees with its count (SC-811) ([b5c0f9b](https://github.com/MGrin/scani-oss/commit/b5c0f9b326d689b8db8f1535973a43274c29ebc8))
* **redis:** bound the cost breaker and the job-event publish so they fail open (SC-1027) ([85dd864](https://github.com/MGrin/scani-oss/commit/85dd864ae45b235620b9ce64011e2848233142bc))
* **ui:** the account picker stays inside its pane, in either direction (SC-1205) ([415d24e](https://github.com/MGrin/scani-oss/commit/415d24ecc178b53fe2db85326cb2982ccd959e99))
* every group surface shows an all-inactive group's worth, labelled (SC-1128) ([40be2a3](https://github.com/MGrin/scani-oss/commit/40be2a36db4f6f7659b616205fa9ac55e47759b9))

## [0.46.0](https://github.com/MGrin/scani-oss/compare/v0.45.0...v0.46.0) (2026-09-19)


### Features

* a scam verdict belongs to the user who gave it (SC-1160) ([8a1ad69](https://github.com/MGrin/scani-oss/commit/8a1ad69d71ce73691a605747ed364153f0e73f28))
* api, data-provider and worker serve their commit at /version.json ([7f2139a](https://github.com/MGrin/scani-oss/commit/7f2139a1e9db71e57c9b78ed00a6a896479f3dd3))
* **i18n:** Arabic, held out of the picker until the layout lands (SC-201) ([458b674](https://github.com/MGrin/scani-oss/commit/458b6746091483e059540fdef1f06a494a38e348))
* **i18n:** finish the right-to-left pass, and pin the rule family that escaped it ([74860f9](https://github.com/MGrin/scani-oss/commit/74860f91059962bce7e41a4db803d43eb889ed49))
* **i18n:** the Arabic faces, and the joining-script gap the PDF marked into words (SC-201) ([77f0a67](https://github.com/MGrin/scani-oss/commit/77f0a67f9673516a1da5e904078420db13342f44))
* **pdf:** a right-to-left statement starts from the right edge (SC-1198) ([800dad4](https://github.com/MGrin/scani-oss/commit/800dad42889fd480e3a5196b59b2f229a483be9b))
* **pdf:** the statement in the reader's language — words, figures and dates (SC-1199) ([eecec75](https://github.com/MGrin/scani-oss/commit/eecec753f86d7b4d28e41ee3d218f7f47c0c84ee))
* **v3:** home runway carries the stale-quote note ([5fa6bbc](https://github.com/MGrin/scani-oss/commit/5fa6bbc638f24ba2ea34f99d6ffe8c8924745ee2))


### Bug Fixes

* **app:** Mark as scam moves into the peek body, where a phone can reach it (SC-1160) ([04edefd](https://github.com/MGrin/scani-oss/commit/04edefd0ed65b833cfceb4a01d0b28b69143f268))
* **db:** every Postgres connection verifies the server ([7fb5231](https://github.com/MGrin/scani-oss/commit/7fb5231babcca2c164ac4c83a3712ebf6eca7acd))
* **demo:** the same_network transfer band is reachable on seeded data ([617c6c2](https://github.com/MGrin/scani-oss/commit/617c6c27de8d45dc3ca2a8076c5ba6036847360c))
* **digest:** a zero included total still sends (SC-1228) ([8ed7d59](https://github.com/MGrin/scani-oss/commit/8ed7d593fcdd1ff48d1434f5b48533b0ada7215d))
* **digest:** quote the dashboard's total, not the rollup's user row (SC-1228) ([e59eb9f](https://github.com/MGrin/scani-oss/commit/e59eb9fca535d68e64ab4ff3c6da86abb4f40a7d))
* **docker:** api and data-provider images stop installing Next.js ([7675cc6](https://github.com/MGrin/scani-oss/commit/7675cc6265507482c2128340d04ad53e0641a892))
* **e2e:** visual and shots refuse a stopped Mailpit by name ([ed1bf65](https://github.com/MGrin/scani-oss/commit/ed1bf65136ad97fbc5d8576a3959ab65312748fe))
* **i18n:** format every Arabic locale in Western digits and the Gregorian calendar ([62e8347](https://github.com/MGrin/scani-oss/commit/62e8347f58defd655885b02d00fc24bd6270a144))
* **i18n:** money is an LTR island, so Arabic stops reading $US (SC-1229) ([9ae1788](https://github.com/MGrin/scani-oss/commit/9ae1788eadb4c08846c984dad5e0c0450c16f006))
* **pdf:** a space in a figure column no longer fails the whole export (SC-1201) ([6fa1a51](https://github.com/MGrin/scani-oss/commit/6fa1a51385226bb752be874671bd749f6c82da5d))
* **ui:** a 403 is not an expired session (SC-1210) ([1fb1b20](https://github.com/MGrin/scani-oss/commit/1fb1b20b39df0eb4213b6873ac79896f7aa02b71))
* **ui:** an amount field still reads the Arabic-Indic digits a keypad types ([d9dbd9e](https://github.com/MGrin/scani-oss/commit/d9dbd9ee783bd8048a87f401036f7bf7e6e93b2b))
* **ui:** Select uses the v3 type scale and caps height to the viewport (SC-990, SC-993) ([e726698](https://github.com/MGrin/scani-oss/commit/e726698ba14023f0bd98e4a55a4242f8dbce54cb))
* **worker:** the postgres crash whitelist no longer names the minifier's variable (SC-1231) ([c0fc692](https://github.com/MGrin/scani-oss/commit/c0fc6922e1156eb5d5563af5594122a170e5a28d))

## [0.45.0](https://github.com/MGrin/scani-oss/compare/v0.44.0...v0.45.0) (2026-09-14)


### Features

* **docs-check:** enforce the AGENTS.md line ceiling stamped on its first line ([d97cfb9](https://github.com/MGrin/scani-oss/commit/d97cfb9aa5934079a231b2c000248fe5da5610de))
* **docs:** pages name the commit they were built from; deploy-probe reads it ([de2d397](https://github.com/MGrin/scani-oss/commit/de2d39759ba7a536309ab6d1a0078c59bffc50fe))
* **frontend:** every route names the document title (SC-996) ([0dac8ff](https://github.com/MGrin/scani-oss/commit/0dac8ff675bd9190d729b78621768cdbe63f9f84))
* **holdings:** make stale-priced holdings findable in the list (SC-981) ([e2121cc](https://github.com/MGrin/scani-oss/commit/e2121cc6bb8b80db2e79fe3e032c41af5476d2e8))


### Bug Fixes

* **cost-basis:** trade fees reach cost basis and realized gains ([127dcb0](https://github.com/MGrin/scani-oss/commit/127dcb01e8d0820e789d771b2f455ece5e3afe5e))
* **queue:** let an idle worker leave Postgres alone long enough to suspend (SC-963) ([dff2d3c](https://github.com/MGrin/scani-oss/commit/dff2d3cb49cb655334d6fc8ce2396c6a85475752))
* stop the transfer-review picker offering the account the money left, and the sheet swallowing the flick that would scroll it ([04814a8](https://github.com/MGrin/scani-oss/commit/04814a8b73f6fbb56ca9799db663f2dd5fb174db))
* **test:** makeToken's default type is crypto, not the first seeded row (SC-967) ([8f0ed25](https://github.com/MGrin/scani-oss/commit/8f0ed25cc9bc159c93d63eb1a8a809d2a8fb95c7))
* **transfer-review:** apply always_a_disposal marks at write time, never on read (SC-1071) ([2058b95](https://github.com/MGrin/scani-oss/commit/2058b959b92ddae07cad6cc456122b1f4e322c95))

## [0.44.0](https://github.com/MGrin/scani-oss/compare/v0.43.0...v0.44.0) (2026-09-11)


### Features

* **auth:** record where a signup came from, so the demo has a funnel step (SC-515) ([cde553e](https://github.com/MGrin/scani-oss/commit/cde553e9669e871922d7715967df4366a9cf4ab6))
* **ci:** alert when Coverage goes red having been green ([2bbdfc1](https://github.com/MGrin/scani-oss/commit/2bbdfc143b95a8f44b3e762a83397461ccfc04ad))
* **settings:** show the cost-basis method, and change it only behind a confirmation (SC-980) ([117b02b](https://github.com/MGrin/scani-oss/commit/117b02b1dba242a8bac08f3db833e1941b3ae7f0))
* **worker:** add the nightly db-backup job ([7a1af05](https://github.com/MGrin/scani-oss/commit/7a1af05da36d97a2d72d3a4fbb3a470036e6af5f))


### Bug Fixes

* port nine drifted oss-eligible paths to the mirror (SC-1105) ([9c5331a](https://github.com/MGrin/scani-oss/commit/9c5331accc94c90231257d6e62dc1a2e9cf16260))
* **ci:** skip the release-notes check job when nothing is compared ([794b6ce](https://github.com/MGrin/scani-oss/commit/794b6ce81deb405e3c74d5cc7b8c5835ab8299b2))
* **docs:** point docs:check at AGENTS.md (SC-1140) ([e4540ef](https://github.com/MGrin/scani-oss/commit/e4540ef5423e604305fd5d76005d2023d8dd08a8))
* **holdings:** headline the inactive total when every listed holding is inactive ([b33edfe](https://github.com/MGrin/scani-oss/commit/b33edfe177760fe139611d8c14e61404a76677a8))
* **holdings:** price a holding by token id, not by symbol ([74d0ee5](https://github.com/MGrin/scani-oss/commit/74d0ee5fc452e8c68389f0d21edcb3e602d9dfc5))
* **oss:** read a block comment by state, so JSX comments are prose (SC-1135) ([7884e42](https://github.com/MGrin/scani-oss/commit/7884e421afe8d13015baf9e1aca095be0f4dce40))
* **oss:** refuse Sentry issue short-IDs, and remove the ones already published (SC-923) ([1e60a7b](https://github.com/MGrin/scani-oss/commit/1e60a7b057e99c120f184464256ea0101e238c13))
* **oss:** run the internal-reference check at the push, not only at commit (SC-1101) ([7713803](https://github.com/MGrin/scani-oss/commit/77138038f49d79e10edb04ac5e7305e2f141b1e3))
* **oss:** the figures refusal names the route that works, not a re-run (SC-992) ([1ae5b56](https://github.com/MGrin/scani-oss/commit/1ae5b56e535ab9119352d13a466d64d180a2874c))
* **oss:** widen check-oss-prose to figure claims about one specific account ([eb45679](https://github.com/MGrin/scani-oss/commit/eb45679cd2d2f6f8b0a5eacab25384c3bd5bbcd9))
* **pricing:** refuse external providers for a manually-priced token type ([3961a4d](https://github.com/MGrin/scani-oss/commit/3961a4dab43ec676776d93a8cd2da4ef0bd75768))
* **tokens:** attribute a custom token's decimals to its creator ([70d2c1d](https://github.com/MGrin/scani-oss/commit/70d2c1d8083b950d66cb7c46a45b180e5791b1e3))

## [0.43.0](https://github.com/MGrin/scani-oss/compare/v0.42.0...v0.43.0) (2026-09-06)


### Features

* **frontend-app:** ROBOTS_POLICY, a runtime robots posture for the image (SC-1108) ([6ca373b](https://github.com/MGrin/scani-oss/commit/6ca373bfb5cf5792bd41a5722c54aeb29f260666))


### Bug Fixes

* **admin:** emit lowercase command names to ioredis in redis-read ([4ddf537](https://github.com/MGrin/scani-oss/commit/4ddf5378897ec55645a2961a85e2e469250cc950))
* **admin:** sign and read one body, read once, so admin POSTs authenticate (SC-1032) ([a782f68](https://github.com/MGrin/scani-oss/commit/a782f68bf047f779e9b14c0034f5a4c70ce5ba5e))
* **shared:** render a future time as "in 12m", not "-12m ago" ([408ceac](https://github.com/MGrin/scani-oss/commit/408ceac1b1d725b19ed356f1f1ec41cec76d9410))

## [0.42.0](https://github.com/MGrin/scani-oss/compare/v0.41.0...v0.42.0) (2026-09-05)


### Features

* **holdings:** surface unexplained opening residue on the holding peek ([92c5492](https://github.com/MGrin/scani-oss/commit/92c5492ae793552483fb4c5938fee5992296c9bb))

## [0.41.0](https://github.com/MGrin/scani-oss/compare/v0.40.0...v0.41.0) (2026-09-04)


### Features

* **jobs:** key four more job warnings so a Russian reader gets Russian (SC-434) ([9b33672](https://github.com/MGrin/scani-oss/commit/9b3367209c06fa1c8c2fa05617610b318cb1d043))


### Bug Fixes

* **ci:** run the jobs a ci.yml-only pull request changes ([8d6cc9a](https://github.com/MGrin/scani-oss/commit/8d6cc9a42a735c5d7e6deb15f3244c5c5d5bde27))

## [0.40.0](https://github.com/MGrin/scani-oss/compare/v0.39.1...v0.40.0) (2026-09-04)


### Features

* **deps:** fail the suite when node_modules is not the lockfile's tree ([7678a04](https://github.com/MGrin/scani-oss/commit/7678a0472b6ed9f7f0a3fd452aee4b20f678dedd))


### Bug Fixes

* **ci:** bound the E2E steps so a timeout reports as a failure, not `cancelled` ([973e7d7](https://github.com/MGrin/scani-oss/commit/973e7d7d5a5343cc57031a4425cb5304917529b2))

## [0.39.1](https://github.com/MGrin/scani-oss/compare/v0.39.0...v0.39.1) (2026-09-04)


### Bug Fixes

* **a11y:** measure every interactive control, not five chosen shapes ([31cba41](https://github.com/MGrin/scani-oss/commit/31cba41741a8261b78ab8ab268144dfa824625ce))
* **oss:** the distinct-symbol arm is a rate, not a count (SC-971) ([dff3b57](https://github.com/MGrin/scani-oss/commit/dff3b5745e165c45e163c68f563fb369d99210ac))
* **providers:** don't borrow a pool candidate whose credential is gone ([8e5d57d](https://github.com/MGrin/scani-oss/commit/8e5d57def4ea599d0ca0247272fe23cf3e13d15c))
* **tests:** drop real account identifiers from a holdings test comment (SC-971) ([836d12e](https://github.com/MGrin/scani-oss/commit/836d12effeb874bab11a524fec072089e1ef4277))
* **ui:** title a peek with an h1 so its outline has a top level ([5f03db2](https://github.com/MGrin/scani-oss/commit/5f03db2ff037909b1df89030d59ad179d1b4009f))

## [0.39.0](https://github.com/MGrin/scani-oss/compare/v0.38.3...v0.39.0) (2026-09-03)


### Features

* **holdings:** say when a value rests on a quote we would not call current ([4859fb0](https://github.com/MGrin/scani-oss/commit/4859fb0506ff0524645f8350d99287d8f10ff36a))
* **jobs:** a job warning carries the key it can be translated under (SC-434) ([1fe39c4](https://github.com/MGrin/scani-oss/commit/1fe39c4f1f09f7debb0f632cd13118c3cc962275))
* **pdf:** order statement runs visually, so a right-to-left name lands where it reads ([1a6da04](https://github.com/MGrin/scani-oss/commit/1a6da04bb4878a40190b706297b8b04b85c36855))
* **scripts:** a deploy probe that refuses when it read the fallback ([a8d9b13](https://github.com/MGrin/scani-oss/commit/a8d9b13c23123cd657f0ae448324b58883b06545))
* **users:** record every cost-basis method change and recompute what it moved ([416f9b2](https://github.com/MGrin/scani-oss/commit/416f9b28d20f2fffee8aacaec2acb91450a74228))


### Bug Fixes

* **demo:** seed wallet accounts with the metadata the importer writes (SC-864) ([33941ab](https://github.com/MGrin/scani-oss/commit/33941ab4e2872237219ed98d23a959f6c88ed99b))
* **holdings:** name the quote the stale note is about, not its position ([774c546](https://github.com/MGrin/scani-oss/commit/774c54669d39ba1605cf5f97158e3a1ed87eb060))
* **oss-bound-paths:** a skip says what it skipped over (SC-835) ([832c688](https://github.com/MGrin/scani-oss/commit/832c68852cc15fc2cab721f172c2ddd5c054c271))
* **pdf:** cut a truncated cell on a character, not on a code unit ([9514f31](https://github.com/MGrin/scani-oss/commit/9514f31c3a212625e0405aead717599543fda0c9))
* **pdf:** do not letterspace a script whose letters join ([eda0d0b](https://github.com/MGrin/scani-oss/commit/eda0d0b59525a74828f0b79cae39fe6d79ee1a4c))
* **pickers:** two account selectors that say the institution twice, or not at all (SC-862) ([4a2676b](https://github.com/MGrin/scani-oss/commit/4a2676b0b8c5ce231bfd7379b7684a7fa5ea7e46))
* **providers:** a token cannot be its own payment (SC-764) ([d057a20](https://github.com/MGrin/scani-oss/commit/d057a20cd423fe5bf2f4500d90c71c937ac082b8))
* **reconciliation:** a bounded ledger source is not an unexplained gap ([6e1a0d3](https://github.com/MGrin/scani-oss/commit/6e1a0d371262649387fd3d4a22e045025826497b))
* **record-picker:** the list says when it continues (SC-862) ([d8c6c70](https://github.com/MGrin/scani-oss/commit/d8c6c70c4ac43db3d36f5a371c25779a8bf6ad59))
* **record-picker:** the one list that may not be cut opts out (SC-862) ([c623396](https://github.com/MGrin/scani-oss/commit/c6233960225ae2428d056ab36e9ca040bc443591))
* **release-notes:** prescribe a recovery this repository can actually run (SC-922) ([61ecad2](https://github.com/MGrin/scani-oss/commit/61ecad227c063bf288090129c0365612fb620e89))
* **review:** own the /review queue paths in @scani/shared ([b9a2c90](https://github.com/MGrin/scani-oss/commit/b9a2c90b189ff3d3a39043dc60314042cfbc03f7))
* **scripts:** the difference arm condemned every healthy index ([383b1a3](https://github.com/MGrin/scani-oss/commit/383b1a3e02430e4d110d0f27e360c9369551d620))
* **scripts:** the identity arm claimed more than it measured ([3a5cb34](https://github.com/MGrin/scani-oss/commit/3a5cb347d7156da246d38f3bcc3adcb368c4e4ee))
* **tests:** strip whole import statements in the route-reachability scan ([d8eed74](https://github.com/MGrin/scani-oss/commit/d8eed74ee74d63a23bbfed76ce8957f0d181c27b))
* **v3-nav:** bound the review badge at 99+, sized against the tile (SC-905) ([2c22625](https://github.com/MGrin/scani-oss/commit/2c226251fb296737f0affc8ace8a08ced1b97c60))
* **v3:** chart axis and tick text follow the document direction ([ed4fca3](https://github.com/MGrin/scani-oss/commit/ed4fca351d10d03653468f9e3060b0a542484535))
* **v3:** the entity picker is a Select, so the tap floor reaches it (SC-978) ([f6cce68](https://github.com/MGrin/scani-oss/commit/f6cce689d390f7b9d22e54707b21373eb76374ca))

## [0.38.3](https://github.com/MGrin/scani-oss/compare/v0.38.2...v0.38.3) (2026-09-02)


### Bug Fixes

* **ci:** give the Coverage job the git history its suite reads ([acf63c0](https://github.com/MGrin/scani-oss/commit/acf63c0b82c0f01d4dd551a4772d94deeb916699))
* **db:** declare the users email-unsubscribe-token index in drizzle ([cf45a39](https://github.com/MGrin/scani-oss/commit/cf45a39b1b812c929f6c3ab65b5b3be13be74530))

## [0.38.2](https://github.com/MGrin/scani-oss/compare/v0.38.1...v0.38.2) (2026-09-02)


### Bug Fixes

* **db:** one account per mailbox — unique index on lower(users.email) ([87610e0](https://github.com/MGrin/scani-oss/commit/87610e056aab4d8b7093e4fe4574a909ec9a334c))

## [0.38.1](https://github.com/MGrin/scani-oss/compare/v0.38.0...v0.38.1) (2026-09-02)


### Bug Fixes

* **transfer-review:** refuse an internal answer across the entity boundary ([581f26b](https://github.com/MGrin/scani-oss/commit/581f26bce691ee6d3ed75b0ed74b6ffb52633bc1))
* **v3:** "committed" means one thing, and estimate-inclusive figures say "projected" ([c4a8a96](https://github.com/MGrin/scani-oss/commit/c4a8a960010f9b13ea4bb82b9d98011e69cd630e))
* **v3:** name the estimated money three figures score as zero (SC-818) ([8a033e4](https://github.com/MGrin/scani-oss/commit/8a033e4b3f995aec65e0994901e1cfdc7d0bef3c))

## [0.38.0](https://github.com/MGrin/scani-oss/compare/v0.37.0...v0.38.0) (2026-09-02)


### Features

* **e2e:** record what tree each visual baseline is a picture of (SC-833) ([b2ae0e8](https://github.com/MGrin/scani-oss/commit/b2ae0e8d480475df99da4c94d4d5866a88852808))
* **frontend:** turn on Sentry browser tracing, the CSP block having lifted ([79ea888](https://github.com/MGrin/scani-oss/commit/79ea888dc85d234ee062f68c8e8916dd981129ad))
* **queue:** open a Sentry span for every BullMQ job dispatch ([9f88117](https://github.com/MGrin/scani-oss/commit/9f8811754c4515f7eced952436f43f9c9c625e3c))


### Bug Fixes

* **dev-stack:** ask Postgres over TCP before calling the stack up ([ba2f411](https://github.com/MGrin/scani-oss/commit/ba2f411fd87a5be90c910aeffe6103e8164c09ff))
* **dev-stack:** say UP INCOMPLETE when a service was never created ([f0c8120](https://github.com/MGrin/scani-oss/commit/f0c8120a8677ec23186f29d6ea9624ec3f85ca0b))

## [0.37.0](https://github.com/MGrin/scani-oss/compare/v0.36.0...v0.37.0) (2026-09-02)


### Features

* **db:** refuse a migration edit that carries no drift declaration ([c07138f](https://github.com/MGrin/scani-oss/commit/c07138fdbfdba0c37fa33012eff700f32fd94829))
* **oss:** refuse an opaque identifier at the boundary, in CI and in both hooks ([95e32e5](https://github.com/MGrin/scani-oss/commit/95e32e529ab99e157b353197c3a1e54d25501045))
* **scripts:** reclaim compose projects whose checkout was deleted ([bd96346](https://github.com/MGrin/scani-oss/commit/bd963462ded3816a000412d0548ae1ca6cabb420))
* **scripts:** refuse a deleted or renamed applied migration ([8c88e9b](https://github.com/MGrin/scani-oss/commit/8c88e9b3c81ba8f3baf2e6970a7bd8fde37663fc))


### Bug Fixes

* **db:** declare 0044's drift from the digest deployed databases actually hold ([38443c2](https://github.com/MGrin/scani-oss/commit/38443c2984f44fe3f319bc9fd20fcd5f4adc23e5))
* **oss:** drop an unused import from the data-shape guard ([060a968](https://github.com/MGrin/scani-oss/commit/060a968164debc102026396b40ef9d5685da7973))
* **oss:** name the values the data-shape guard cannot judge, and fail its scan closed ([940f947](https://github.com/MGrin/scani-oss/commit/940f947590285bcfdfbb98cd060126a8748ba23f))
* **oss:** scan from the merge base, not the base branch's tip ([58af437](https://github.com/MGrin/scani-oss/commit/58af437226b010e87a2ec872e4874bef5c9077e0))
* **oss-guard:** a population read only in part is not a PASS ([f7c6e9e](https://github.com/MGrin/scani-oss/commit/f7c6e9e7266c30a46bdffa99dc882e9b07e46ada))
* **scripts:** narrow four exports knip reported as unused ([d4b6bd9](https://github.com/MGrin/scani-oss/commit/d4b6bd9c5964cb34c22db8907c78825c1f7915a7))


### Reverts

* **db:** drop the released-digest test — its data source cannot answer ([878fbbd](https://github.com/MGrin/scani-oss/commit/878fbbd137b71fb00a521d8811b44d4d0e13c695))

## [0.36.0](https://github.com/MGrin/scani-oss/compare/v0.35.0...v0.36.0) (2026-09-01)


### Features

* **oss-guards:** report prose that describes a deployment on lines that travel ([082b584](https://github.com/MGrin/scani-oss/commit/082b584fb6d2b2392f609b64640832b50266baef))


### Bug Fixes

* **db:** let a declared comment-only migration edit past the drift refusal ([37529d3](https://github.com/MGrin/scani-oss/commit/37529d3af7dda948725eb703abd40abfe2ff355d))
* **worker:** fire the stale-sync alarm on entering a condition, not per probe ([a9d2326](https://github.com/MGrin/scani-oss/commit/a9d23262efca424c464bc24cffcb10d76025d804))

## [0.35.0](https://github.com/MGrin/scani-oss/compare/v0.34.1...v0.35.0) (2026-09-01)


### Features

* **app:** ship Simplified Chinese on all three surfaces ([0898891](https://github.com/MGrin/scani-oss/commit/0898891d52a995b669f12d2314c79853c28e5833))
* **holdings:** let the hourly sync anchor a position the chain measures at zero ([be5fcd5](https://github.com/MGrin/scani-oss/commit/be5fcd5d8b3dbe10b3c4ada551843103493c4827))
* **holdings:** the movement form can state a transfer's fee (SC-889) ([7f61d9e](https://github.com/MGrin/scani-oss/commit/7f61d9eae68e3d79a4829a0dfac361a062529648))
* **i18n:** Indonesian (id) across all three translated surfaces (SC-761) ([ae7c094](https://github.com/MGrin/scani-oss/commit/ae7c09406078b1c14194debea9bbedafec95337d))
* **oss:** refuse a new production-looking figure on an added line (SC-887) ([70fbb17](https://github.com/MGrin/scani-oss/commit/70fbb172671f7161f70b7a658af66590bf46821f))
* **reconciliation:** see where a person's rows and an importer's meet (SC-858) ([6f56dd4](https://github.com/MGrin/scani-oss/commit/6f56dd46d08bcd0a4f8587984cf73c93b73a6e6a))
* **review:** answer the fee keys in zh (SC-888) ([d27c652](https://github.com/MGrin/scani-oss/commit/d27c65216f1778fa7cf9ad34245d9ad61ff71810))
* **review:** the queue's split can say part of an outflow was a fee (SC-888) ([1ba5938](https://github.com/MGrin/scani-oss/commit/1ba5938d3773dbb676f5e9a90f1a0e8cdcd3f0c3))
* **transfers:** let a declared transfer state its fee (SC-857) ([d212767](https://github.com/MGrin/scani-oss/commit/d212767d93800a05d2a35598115e8fc868706961))
* **ui:** one AccountPicker, and rank a transfer's destinations ([e80f9c9](https://github.com/MGrin/scani-oss/commit/e80f9c954ee1933891586f29162ee22ee5b2944a))


### Bug Fixes

* **app:** keep the app origin out of search indexes ([cb1f92b](https://github.com/MGrin/scani-oss/commit/cb1f92b57691b91a56a98a0aacb68dd2f2eaf982))
* **chunks:** make the route-chunk retry a retry (SC-890) ([cc5bb48](https://github.com/MGrin/scani-oss/commit/cc5bb487e1c9ff483a8e5b93efc99d851ff11081))
* **domain:** break the transfer-matching import cycle (SC-902) ([380328d](https://github.com/MGrin/scani-oss/commit/380328d5334d7b245251af693ec3d0e80148c186))
* **e2e:** name the service and the disk when the stack fails to start ([1b23b64](https://github.com/MGrin/scani-oss/commit/1b23b640878ec61b3413a07150ebd9c060f246cf))
* **e2e:** refuse a visual baseline the harness cannot vouch for ([11ae20d](https://github.com/MGrin/scani-oss/commit/11ae20dc8c4000e2836e8bdb65c8648cb7a5c491))
* **holdings:** ask the chain whether an absent token left the wallet ([1d3aa9a](https://github.com/MGrin/scani-oss/commit/1d3aa9a2bfc4efac270c569f06748c1b11fd0933))
* **holdings:** use the project-configured Decimal in the movement form ([3abd763](https://github.com/MGrin/scani-oss/commit/3abd76360675d03e9f8be5f96bbd591ef021bcb9))
* **i18n:** reach the new picker's strings, and stop pinning a doubled label ([621fd6c](https://github.com/MGrin/scani-oss/commit/621fd6c2cc75514cc056322f881213b75796a857))
* **ibkr:** anchor the Flex attribute regex so cash rows keep their own type ([d4b58b2](https://github.com/MGrin/scani-oss/commit/d4b58b20ccbcf503227ecb5eb399eab78fda1e39))
* **ibkr:** let a cash row that carries a date and no time reach the ledger ([1c19091](https://github.com/MGrin/scani-oss/commit/1c190911cfaa4207a133aab8e28d6dfcf8c8009c))
* **ibkr:** retract the completeness claim a Flex window cannot support ([10d9bd2](https://github.com/MGrin/scani-oss/commit/10d9bd2e79b1dedbfa1f8d7e80859a49d1dd32bb))
* **ibkr:** warn on cash rows dropped for a blank required field ([0872c53](https://github.com/MGrin/scani-oss/commit/0872c53910da7c76625c6f58bc2a4340787533fb))
* **oss:** make the figure guard's own denominator read as a sentence (SC-887) ([de0e8cb](https://github.com/MGrin/scani-oss/commit/de0e8cb7c184a8d773d88bbcd44e4874fd833ce7))
* **providers-google-sheets:** refuse a price whose currency is unknown ([70af184](https://github.com/MGrin/scani-oss/commit/70af18467d5e73b232e57321396d4c6c2adb810f))
* **queue:** bound the whole enqueue, not just queue.add ([5c25455](https://github.com/MGrin/scani-oss/commit/5c254552b22d55fc51af4bc134f853dc5906365f))
* **queue:** evict a finished job squatting on a deterministic jobId ([6c72cf5](https://github.com/MGrin/scani-oss/commit/6c72cf556ffaf0fd5a41c8cae614967d7af8ac38))
* **review:** badge sums what each feed row represents (SC-860) ([5be7c9b](https://github.com/MGrin/scani-oss/commit/5be7c9bddb0bda5c8c556c99b7801367578427ad))
* **review:** stop saying the institution twice on the rest of the sheet ([aaa683f](https://github.com/MGrin/scani-oss/commit/aaa683fc8aed005dbe93ffb362e3a0d0279ae45e))
* **shared:** drop a repeated institution from either end of the name ([2765f83](https://github.com/MGrin/scani-oss/commit/2765f83587d8b16d727118edc8be397fff8989e7))
* **shared:** require punctuation before dropping a repeated institution ([af8d7f1](https://github.com/MGrin/scani-oss/commit/af8d7f1baaf3c08e8fe96925348ab2d4e8c93b39))
* **transfer-review:** move a destination anchor nobody else will observe ([d927974](https://github.com/MGrin/scani-oss/commit/d9279748ebc4d81321c8ada12f2ff9e7dfcad132))
* **transfer-review:** stop the split refusal prescribing a disposal ([ab35782](https://github.com/MGrin/scani-oss/commit/ab3578240717ea1a2dfb25bc4a0ab8ac07614659))
* **ui:** keep the last account out of its own fade ([bfda1f4](https://github.com/MGrin/scani-oss/commit/bfda1f4c61f0d043dc79a69214e206cfe1b3afcb))
* **v3:** give the review sub-queues navigation, and guard reachability ([06e7632](https://github.com/MGrin/scani-oss/commit/06e7632836397c608ce502413d90e03226ca73a7))
* **vendors:** let mergePreview's failures through as the 500 they are (SC-897) ([9d5c9e7](https://github.com/MGrin/scani-oss/commit/9d5c9e7393ba03d29bf4dd3a6fb26f4a517a5bd6))
* **vendors:** map merge's ownership refusal to NOT_FOUND (SC-885) ([4db3ee5](https://github.com/MGrin/scani-oss/commit/4db3ee5e5a75121364a98ed42223dc30cbe2327b))
* **worker:** give the setpriv-dropped process a HOME it can enter ([72676d6](https://github.com/MGrin/scani-oss/commit/72676d6c8d03057e4320ed764561e9a10bab932d))

## [0.34.1](https://github.com/MGrin/scani-oss/compare/v0.34.0...v0.34.1) (2026-08-28)


### Bug Fixes

* **app:** every surface that shows a token name shows the reader's ([14336fb](https://github.com/MGrin/scani-oss/commit/14336fb969ce5c4c4264a3d44fb9fff4d7b08478))
* **docs:** serve robots.txt, and link the llms-full.txt we publish ([9be0ffb](https://github.com/MGrin/scani-oss/commit/9be0ffb99beef97cb8419796d7f2613f7e29a1be))
* **docs:** type-check the docs tests without dropping astro check ([df88601](https://github.com/MGrin/scani-oss/commit/df8860193f065810ad20c99b69e38c0a864f1f51))

## [0.34.0](https://github.com/MGrin/scani-oss/compare/v0.33.0...v0.34.0) (2026-08-28)


### Features

* **app:** translate the token type name instead of rendering Postgres prose ([aeaf8be](https://github.com/MGrin/scani-oss/commit/aeaf8be0c0feb13f0e6ad50fedd03752b2b5e839))
* **data-provider:** report the hourly request limit a key is subject to ([6193053](https://github.com/MGrin/scani-oss/commit/6193053c06b8281aea9c730ec7b9383d8b1691b3))


### Bug Fixes

* **app:** a fiat holding shows its currency name in the reader's language ([bee9c4b](https://github.com/MGrin/scani-oss/commit/bee9c4bd961d8251c43d75cc93388df2759783e1))
* **app:** account for estimated bills above the upcoming feed ([89e04e8](https://github.com/MGrin/scani-oss/commit/89e04e87648f3d1b8f71ac287c7e7e0a354c933e))
* **app:** the overdue tile leaves out estimates too, and now says so ([0954d25](https://github.com/MGrin/scani-oss/commit/0954d2562678c7281971fcd776df11feeb2014bd))
* **hooks:** a pre-push hook, because cherry-picks reach the mirror unchecked ([0ed8b23](https://github.com/MGrin/scani-oss/commit/0ed8b235ae97cfad10a3a09b9f96d73730aa5049))
* **hooks:** the refusal printed advice a pusher cannot follow ([c9172f6](https://github.com/MGrin/scani-oss/commit/c9172f6d380932c255add8a42abb8c820e95e10f))

## [0.33.0](https://github.com/MGrin/scani-oss/compare/v0.32.0...v0.33.0) (2026-08-28)


### Features

* **app:** ship Japanese on all three surfaces ([b4bd279](https://github.com/MGrin/scani-oss/commit/b4bd27998bc46a75e4a9329607d7a47efbf6d258))
* **portfolio:** report every disposal in a portfolio over a window ([6e69a53](https://github.com/MGrin/scani-oss/commit/6e69a53258550887c7972b7c21d841a356308138))


### Bug Fixes

* **email:** compare every leaf, not the ones over 24 characters ([88321a9](https://github.com/MGrin/scani-oss/commit/88321a96e1589605eaeb3b196f4b3c82797ab1a1))
* **i18n:** a French Vault is a savings goal, not a strongbox ([c8297ac](https://github.com/MGrin/scani-oss/commit/c8297ac8908baadb89ce7314caf02ea3987d05fc))
* **money:** show the history estimate on the upcoming feed, marked ([8aae30f](https://github.com/MGrin/scani-oss/commit/8aae30f3603dfa66146a15770e6a212c3bf89c15))

## [0.32.0](https://github.com/MGrin/scani-oss/compare/v0.31.0...v0.32.0) (2026-08-28)


### Features

* **app:** ship European Portuguese on all three surfaces ([712ce1f](https://github.com/MGrin/scani-oss/commit/712ce1f6bacaaa33dce7c20f4216f908d654631d))

## [0.31.0](https://github.com/MGrin/scani-oss/compare/v0.30.0...v0.31.0) (2026-08-28)


### Features

* **app:** ship Spanish, complete rather than started ([bd1cd0f](https://github.com/MGrin/scani-oss/commit/bd1cd0fc5588a4ab174eb7a17ceb37a030a9abff))
* **payments:** offer the last settled amount as an estimate for variable payments ([0329444](https://github.com/MGrin/scani-oss/commit/0329444ab9f6f0020588af2c858f7cfedd2aa57e))

## [0.30.0](https://github.com/MGrin/scani-oss/compare/v0.29.0...v0.30.0) (2026-08-28)


### Features

* **app:** ship French, complete rather than started ([6ea577a](https://github.com/MGrin/scani-oss/commit/6ea577ad0d6ea31e1415995c713a367b5ae7c7f5))
* **email:** the French letter, and a leak guard that can see it ([bd66c6c](https://github.com/MGrin/scani-oss/commit/bd66c6c5e33eb8b3990f2777f60faae89d9959a1))
* **pdf:** bundle Han faces so CJK statements stop rendering [?] ([39a3e6a](https://github.com/MGrin/scani-oss/commit/39a3e6aa9ee9f3479d81d9c8f6246fb49f4af5b4))


### Bug Fixes

* **repo:** ignore editor-local state, which a tracked sibling did not cover ([1ad16a9](https://github.com/MGrin/scani-oss/commit/1ad16a9d50a4ec2678d30fc13d17e1273d04dbfe))
* **repo:** make agent scratch uncommittable in every checkout ([2583402](https://github.com/MGrin/scani-oss/commit/2583402746887e9b4b093516eb1e2c76eb782772))
* **scripts:** a git that could not run is UNKNOWN, never a clean index ([35fdaa9](https://github.com/MGrin/scani-oss/commit/35fdaa96527548e7ab3307a348d52546ea8c57c0))
* **scripts:** a git that failed is UNKNOWN, never a clean tree ([00f4ef6](https://github.com/MGrin/scani-oss/commit/00f4ef6bc8c67071ae637790f9da464eebc08933))
* **scripts:** drop an export this repo has no caller for ([5775f87](https://github.com/MGrin/scani-oss/commit/5775f87de2b10297b1e2636ff095034b8a7fa807))
* **scripts:** refuse a mutation whose new content changes nothing ([34e3022](https://github.com/MGrin/scani-oss/commit/34e3022417c5ec32a52f0877199e960d987277ae))
* **scripts:** the census printed a claim about an extension the repo lacks ([c4cedcc](https://github.com/MGrin/scani-oss/commit/c4cedccf0359046fa9a3b5bf8140522dc30167cf))
* **scripts:** the tRPC census scanned 0 of the files directly under scripts/ ([3435634](https://github.com/MGrin/scani-oss/commit/3435634840fd74c8d659ab2ab4e2b32cdc0a03d0))
* **tests:** a // line comment cannot open a comment block ([d61357d](https://github.com/MGrin/scani-oss/commit/d61357dba6b52e13c2835724139f8474a5fcad4d))
* **ui:** mirror the three animations dir cannot mirror ([048671b](https://github.com/MGrin/scani-oss/commit/048671b65978bff4b80943ed4e8837c88c93b35e))
* **ui:** the rtl cascade guard was checking the wrong pairs ([f812ad4](https://github.com/MGrin/scani-oss/commit/f812ad4a37b360c4d165be06ef78611ad274697f))
* **v3:** two call sites formatted from the device, not the chosen language ([941cf25](https://github.com/MGrin/scani-oss/commit/941cf25b90d8b01ef082f10c84555f1fca12aee4))

## [0.29.0](https://github.com/MGrin/scani-oss/compare/v0.28.0...v0.29.0) (2026-08-28)


### Features

* **ui:** mirror v3 and the design system under dir="rtl" ([f28ebe2](https://github.com/MGrin/scani-oss/commit/f28ebe2150b77b846d01b91193ed27312b16e5da))


### Bug Fixes

* **ui:** mirror the Switch thumb and pin why rtl: wins ([57dd92a](https://github.com/MGrin/scani-oss/commit/57dd92a5535a3cb8f17d218b7412a437c22a8809))

## [0.28.0](https://github.com/MGrin/scani-oss/compare/v0.27.0...v0.28.0) (2026-08-28)


### Features

* **app:** offer closed positions on the wallet review card ([cca9338](https://github.com/MGrin/scani-oss/commit/cca93388709655be481d7eb9f8114176e2e9145a))
* **providers:** name the positions a wallet traded and no longer holds ([24ba238](https://github.com/MGrin/scani-oss/commit/24ba238a063213280bece6265f5ded0980854942))

## [0.27.0](https://github.com/MGrin/scani-oss/compare/v0.26.0...v0.27.0) (2026-08-27)


### Features

* **scripts:** report the api procedures that have never been called ([e2982af](https://github.com/MGrin/scani-oss/commit/e2982af8ce79e0ba5873fee76aa9b6af9e8dde8e))


### Bug Fixes

* **api:** put every tRPC call on the Sentry performance trace ([5169144](https://github.com/MGrin/scani-oss/commit/5169144c348f455e9a32ae7c5294e34a7023eb3c))
* **scripts:** say in the output that the no-caller list is a ceiling ([bf6f5c1](https://github.com/MGrin/scani-oss/commit/bf6f5c17b8a00841acfceabb52d467c98fb8a4e0))

## [0.26.0](https://github.com/MGrin/scani-oss/compare/v0.25.0...v0.26.0) (2026-08-27)


### Features

* **api:** record which tRPC procedures anything still calls ([600ebac](https://github.com/MGrin/scani-oss/commit/600ebac0874721311a0e3de91a69452986dcc765))
* **db:** date the procedure-call record with first_seen_at ([c1c18bb](https://github.com/MGrin/scani-oss/commit/c1c18bb95d6eb4b5659539777e0fb81584ac323f))


### Bug Fixes

* **scripts:** normalise the release-notes discriminator to UTC ([600ebac](https://github.com/MGrin/scani-oss/commit/600ebac0874721311a0e3de91a69452986dcc765))

## [0.25.0](https://github.com/MGrin/scani-oss/compare/v0.24.1...v0.25.0) (2026-08-27)


### Features

* **scripts:** census tRPC procedure callers in both call forms ([1570c96](https://github.com/MGrin/scani-oss/commit/1570c96ed1dc3daa18b9e113726af76ecf9206cf))


### Bug Fixes

* **api:** let the woff declaration reach any project that compiles fonts.ts ([1182635](https://github.com/MGrin/scani-oss/commit/1182635767ef3595762c95ca3eb5c3db47d72cae))
* **scripts:** refuse a killed docs:check spawn instead of returning zeros ([be012d9](https://github.com/MGrin/scani-oss/commit/be012d92ae662e1a348847a6dc43c890407f10e4))
* **scripts:** repoint the budget census at the shared docs:check runner ([79a8376](https://github.com/MGrin/scani-oss/commit/79a8376e6939a807b0b5133c77a38ce69a67abb9))

## [0.24.1](https://github.com/MGrin/scani-oss/compare/v0.24.0...v0.24.1) (2026-08-27)


### Bug Fixes

* **oss-guards:** stop reading a dead git call as a determinate answer ([40adbc8](https://github.com/MGrin/scani-oss/commit/40adbc83dab9f843a1a999d4416eb90f2bf1f339))

## [0.24.0](https://github.com/MGrin/scani-oss/compare/v0.23.1...v0.24.0) (2026-08-27)


### Features

* **scripts:** group the unparseable notice by whether a sibling covers it ([18b18e0](https://github.com/MGrin/scani-oss/commit/18b18e0a43043428e5a403e91d06e7d26f55b52a))


### Bug Fixes

* **docs:** say that knip gates exports and types, which it has since SC-558 ([10ddddb](https://github.com/MGrin/scani-oss/commit/10ddddbf52270dd76e9cd7d7c60c591557facb9b))
* **release:** the duplication caveat holds only if the whole branch is behind ([8c9ed1b](https://github.com/MGrin/scani-oss/commit/8c9ed1b98a85d949f3e4fe16fac9989b64d9d188))

## [0.23.1](https://github.com/MGrin/scani-oss/compare/v0.23.0...v0.23.1) (2026-08-27)


### Bug Fixes

* **db:** stop telling every reader to run one deployment's script ([ea81ca6](https://github.com/MGrin/scani-oss/commit/ea81ca6fd84506bf9a227e7a1e888fc245f2fdf9))
* **dev:** declare the dev:api script the docs prescribe ([75e83b8](https://github.com/MGrin/scani-oss/commit/75e83b846919b5e3e5ed8257c0784d0732ec2205))
* **e2e:** name the docker escape hatch, and document the vars it needs ([08d5613](https://github.com/MGrin/scani-oss/commit/08d5613fa93b7a3fea193116e6b1d220a1b5c104))
* **e2e:** resolve the stack's database instead of assuming `scani` ([5c8ec6d](https://github.com/MGrin/scani-oss/commit/5c8ec6dbe4d3df346bcc6a1600b527c374eb02ad))
* give subprocess tests a budget bunfig could never supply ([#288](https://github.com/MGrin/scani-oss/issues/288)) ([d7af10f](https://github.com/MGrin/scani-oss/commit/d7af10f1af15b6885c069f757c96c45ee9f8065e))
* **guards:** see a prescribed script written without run ([e2ed3d4](https://github.com/MGrin/scani-oss/commit/e2ed3d4bc288c9aa189f1f2c0a59f4762969970b))

## [0.23.0](https://github.com/MGrin/scani-oss/compare/v0.22.0...v0.23.0) (2026-08-27)


### Features

* **dev-stack:** start only what a gate uses, with --infra-only ([4699301](https://github.com/MGrin/scani-oss/commit/4699301770b2a498e65b91f725f72e73647fc0eb))
* **oss-guards:** let the branch classifier answer about a ref, not just HEAD ([3780923](https://github.com/MGrin/scani-oss/commit/3780923c564432ff4b67121779c12bdcf7374963))
* **scripts:** say the pr-ready check is not available here ([b0ffceb](https://github.com/MGrin/scani-oss/commit/b0ffceb3ba580b794a47ae0b40a29f047cf70bbe))


### Bug Fixes

* **dev-stack:** let --wait supervise only what is meant to stay up ([65d0e00](https://github.com/MGrin/scani-oss/commit/65d0e00de165029b5c05e972535f81e84c2b398c))
* **hooks:** stop advising a bypass that would commit conflict markers ([8df9ec6](https://github.com/MGrin/scani-oss/commit/8df9ec63a8db5b14fb006af2256a09f124c6f1d5))
* **scripts:** bind every file that states the published image set ([b7f2fdd](https://github.com/MGrin/scani-oss/commit/b7f2fdd2d3cb0435ccd8494628fcb5d5ff851e59))
* **scripts:** bind the prose that states the published image set ([90eeb01](https://github.com/MGrin/scani-oss/commit/90eeb0178d63f4ee05c80a5f0fb5b764aaa27529))
* **scripts:** do not read the workspace package @scani/db as an image ([90eeb01](https://github.com/MGrin/scani-oss/commit/90eeb0178d63f4ee05c80a5f0fb5b764aaa27529))
* **scripts:** stop the image-set test naming a private infra path ([8885895](https://github.com/MGrin/scani-oss/commit/8885895355f48498189c68997ff106d64f6c4953))
* **tests:** reset the stub value beforeEach, not just the counters beside it ([c84195d](https://github.com/MGrin/scani-oss/commit/c84195d6999bd7c612097833d54781107a16237e))

## [0.22.0](https://github.com/MGrin/scani-oss/compare/v0.21.0...v0.22.0) (2026-08-26)


### Features

* report compose stacks that have no checkout behind them ([#267](https://github.com/MGrin/scani-oss/issues/267)) ([d4399a6](https://github.com/MGrin/scani-oss/commit/d4399a6f1a3d699329fa0bac7a54850ee9f70909))


### Bug Fixes

* **scripts:** make the NUL guard answer about the repo, not the cwd ([193b56f](https://github.com/MGrin/scani-oss/commit/193b56f1470cbd306da02d7cf10e49b47edee4ca))
* **scripts:** refuse a literal NUL byte in a tracked source file ([cf29a1e](https://github.com/MGrin/scani-oss/commit/cf29a1e5d904733ca0d03827778573618a6b890d))
* **tests:** make in-repo test fixtures uncommittable ([1942376](https://github.com/MGrin/scani-oss/commit/19423765309d72ec34a3ca2bbcc43be72a7db438))

## [0.21.0](https://github.com/MGrin/scani-oss/compare/v0.20.0...v0.21.0) (2026-08-26)


### Features

* **app:** let the user confirm or override the measured drain ([fa63441](https://github.com/MGrin/scani-oss/commit/fa63441afdc0ea07ff3c70037b218326e724cdd5))
* **money:** say who classified the money the burn is made of ([51879b3](https://github.com/MGrin/scani-oss/commit/51879b3406bf2d9f997f9be15fd61e41cb86e301))


### Bug Fixes

* **api:** make input strictness reach nested and refined schemas ([2c688e8](https://github.com/MGrin/scani-oss/commit/2c688e8f3f1ae94d80aaeae6585bb2b217afdc4d))
* **api:** project the current user instead of returning the row ([bc2bf5c](https://github.com/MGrin/scani-oss/commit/bc2bf5cd017c4ffcce644b5a98339bb8f14afb53))
* **api:** refuse input parameters no schema declares (SC-675) ([e3655d8](https://github.com/MGrin/scani-oss/commit/e3655d87f50b2b1a8d852543535e49acac41aaa5))
* **api:** refuse undeclared parameters on a discriminated-union input ([c40f83b](https://github.com/MGrin/scani-oss/commit/c40f83b3d8ecddbe335b7b46c78c25126eb6221b))
* **app:** a burn-provenance share under half a percent printed 0% ([d999e15](https://github.com/MGrin/scani-oss/commit/d999e1542fc8692433f1817f7bc1a523cbc127d7))
* **app:** grey out a zero override instead of letting it 400 ([5a85c84](https://github.com/MGrin/scani-oss/commit/5a85c84378cb7083dfb2b29d9ff530191012b7f4))
* **app:** render no affordance rather than throwing on an older api ([70708fc](https://github.com/MGrin/scani-oss/commit/70708fc60613ef42e8740e1e8feef71ec606889a))
* **dev-stack:** wait for healthchecks on up, and say what was verified ([caecf03](https://github.com/MGrin/scani-oss/commit/caecf034cc18fab438b69582d3ac84a7e73f59ba))
* **docker:** read PORT in the backend healthchecks instead of hardcoding it ([7799c84](https://github.com/MGrin/scani-oss/commit/7799c8485e20a622e89cb2a18fda1eb45170cb22))
* invent the owner's name in the payment-description fixtures ([3fb35bd](https://github.com/MGrin/scani-oss/commit/3fb35bdfedfc670c3779e2bf80ef37f3f0191d9c))
* invent the second payee in the payment-description fixtures ([80aa62b](https://github.com/MGrin/scani-oss/commit/80aa62b475aeafff6a51cbb51fa052bf1f7ebe8a))
* use an invented address pair in the transfer-rule fixtures ([e1f9b5e](https://github.com/MGrin/scani-oss/commit/e1f9b5ef4aae13a68306842242e2296a49a5464d))
* use invented fixtures for the observed-burn figures ([17f2339](https://github.com/MGrin/scani-oss/commit/17f233995f48eff9ef200662760cb201aa91acff))

## [0.20.0](https://github.com/MGrin/scani-oss/compare/v0.19.0...v0.20.0) (2026-08-26)


### Features

* **db:** the user may override or confirm the measured monthly drain ([4fe6fd6](https://github.com/MGrin/scani-oss/commit/4fe6fd6fba4b8a4d061c900c5fd0f7cb7813dafa))


### Bug Fixes

* name the statistic, and print the median beside it ([0789bc0](https://github.com/MGrin/scani-oss/commit/0789bc0074080c9a2918f83a385962ecf1c0f3e9))
* **release:** say that one override block may carry several messages ([0789bc0](https://github.com/MGrin/scani-oss/commit/0789bc0074080c9a2918f83a385962ecf1c0f3e9))
* **review:** decode who answered from the source column, never the timestamp ([bf6ce3a](https://github.com/MGrin/scani-oss/commit/bf6ce3ab93783dd2c50fb65881fd53c5aec156f5))
* the forecast page answers from observed burn, like the home line ([0789bc0](https://github.com/MGrin/scani-oss/commit/0789bc0074080c9a2918f83a385962ecf1c0f3e9))

## [0.19.0](https://github.com/MGrin/scani-oss/compare/v0.18.0...v0.19.0) (2026-08-26)


### Features

* **domain:** the valuation chain takes a database transaction ([04b604c](https://github.com/MGrin/scani-oss/commit/04b604ca0b3d894d2ea081caceb7029cb939360d))
* **entities:** separate personal and company assets with an ownership boundary ([28d437a](https://github.com/MGrin/scani-oss/commit/28d437acebe4bc0964804e2361dfe0e38993ce77))
* **money:** cashflow forecast and runway from recurring payments ([3f0031d](https://github.com/MGrin/scani-oss/commit/3f0031deda804a3ecfca19af3d2a4dd08a5eed29))
* **oss:** port the three shared guards the mirror was missing ([91f1624](https://github.com/MGrin/scani-oss/commit/91f1624da8ca7ab3f9ea2078a70ae9215b024b87))
* **payments:** measure burn as money leaving the tracked perimeter ([fc0bdb0](https://github.com/MGrin/scani-oss/commit/fc0bdb0d6e91322d54889049951144a42f2403da))


### Bug Fixes

* **app:** make record-movement a page with a searched holding field ([3554b91](https://github.com/MGrin/scani-oss/commit/3554b914639035b7b4a6632ccbb25502e6f73164))
* **db:** decide read-only from the entry point's directory, not its name ([35b00dd](https://github.com/MGrin/scani-oss/commit/35b00dd0e22e1f419cb50a7312ca82a25e72ee1c))
* **dev-stack:** `down` removes orphans, and says what it verified ([616989f](https://github.com/MGrin/scani-oss/commit/616989fa9e0a964508b9179e2adfdc4b65df7e8e))
* **docker:** keep every per-app .env out of the build context ([4bdfcb9](https://github.com/MGrin/scani-oss/commit/4bdfcb97530b30753acc774fd38e702203c80971))
* **domain:** export the transaction-sources subpath the file already is ([2ce02ad](https://github.com/MGrin/scani-oss/commit/2ce02ad52993e22a291fb6b82da414bdc21fcb95))
* **holdings:** a balance below zero says why, instead of reading as theft ([7b339db](https://github.com/MGrin/scani-oss/commit/7b339db04590e267f72f823adf891e6a8d9d6bb5))
* **holdings:** an internal answer records the opening of the holding it creates ([9a20a2e](https://github.com/MGrin/scani-oss/commit/9a20a2ec4d60501efcdb995a41c07f4bdb9458cc))
* **holdings:** move both anchors when the owner declares a transfer ([#210](https://github.com/MGrin/scani-oss/issues/210)) ([92266e5](https://github.com/MGrin/scani-oss/commit/92266e5b0c7412928affc4c2f97a49bdf2ce1945))
* **http-fetch:** a quadratic regex on attacker-controlled markup — shipped in v0.15.0 (SC-208) ([6b08be4](https://github.com/MGrin/scani-oss/commit/6b08be435beeb0242e87acf7a5ec0c98ac4612c9))
* **i18n:** drop the orphan destinationScope key from the v3 locales ([5f4810a](https://github.com/MGrin/scani-oss/commit/5f4810af31cb02db1adcc3a0720f61e8df4b0db7))
* **knip:** deps:unused could not see 188 of 197 domain source files ([4a938ba](https://github.com/MGrin/scani-oss/commit/4a938ba6e9aab1d4693073a341403f1ceed1f799))
* **oss-guard:** count boundary markers by set difference, not by diff ([b799e82](https://github.com/MGrin/scani-oss/commit/b799e82e5a46ca6989d38b144617a11eb64177b0))
* **oss-guard:** decide boundness from the tree, not from descent ([7f53e9a](https://github.com/MGrin/scani-oss/commit/7f53e9a156a485693b8e965c8231c9c70c92ef63))
* **oss-guard:** weigh marker shares, not marker presence ([3cb1221](https://github.com/MGrin/scani-oss/commit/3cb1221a8455c06679559cb481e48424c46a3f9a))
* **oss:** a prescribed command has to resolve in this repo ([8993664](https://github.com/MGrin/scani-oss/commit/8993664b2133f0c8457404f19f17454e80422d6d))
* **oss:** name both causes of a missing release entry, and a recovery that does not duplicate (SC-621) ([fcb684e](https://github.com/MGrin/scani-oss/commit/fcb684e934ae1a5fce6f60f09c5c60736a9318f8))
* **oss:** refuse a pull-request body that would replace every commit message (SC-638) ([fbf42c4](https://github.com/MGrin/scani-oss/commit/fbf42c45a1e15a13b8c0c24f641aaf96d47d83bf))
* **oss:** restore the favicon wording a port adaptation depends on ([6349359](https://github.com/MGrin/scani-oss/commit/6349359689aadbbc01298630be569ab2f3535639))
* **oss:** scope OSS_ALLOW_NEW_FILES to new files (SC-639) ([b9b853f](https://github.com/MGrin/scani-oss/commit/b9b853fae76b097ff46d235985ecb2cba9e523e3))
* **oss:** the refusal messages name a command this repo ships ([62bb575](https://github.com/MGrin/scani-oss/commit/62bb5754e525e351caf24c84f59da79c0193b0b7))
* **payments:** make the runway line's committed share readable, and stop it linking to a page that contradicts it ([ee8c1ac](https://github.com/MGrin/scani-oss/commit/ee8c1aca74aee18d40a42c683406cb690bb53e8b))
* **payments:** roll the materialisation horizon on a schedule ([ec15c57](https://github.com/MGrin/scani-oss/commit/ec15c57c684fdced20805c7aa0e5f9ac8af610f8))
* **release-notes:** a fork PR gets a read-only token, so report via pull_request_target ([1ac79bc](https://github.com/MGrin/scani-oss/commit/1ac79bccbb8d0314c6a8097d37fc780671a4c45f))
* **release-notes:** report on an ordinary pull request so the check can be required ([1ac79bc](https://github.com/MGrin/scani-oss/commit/1ac79bccbb8d0314c6a8097d37fc780671a4c45f))
* **release-notes:** the dispatch control found two defects in its own workflow ([5eac264](https://github.com/MGrin/scani-oss/commit/5eac2645d3641d914916856dee13a8e9bad32573))
* **returns:** stop the opening anchor inventing a contribution, and stop one day absorbing ten weeks — shipped in v0.15.0 ([6b08be4](https://github.com/MGrin/scani-oss/commit/6b08be435beeb0242e87acf7a5ec0c98ac4612c9))
* **transfers:** reopening a declared transfer puts both balances back ([f5a30c0](https://github.com/MGrin/scani-oss/commit/f5a30c0a87aac3134739dbcd259dacfcbaf09c26))
* **transfers:** reopening an internal answer removes the holding it created ([612cfaf](https://github.com/MGrin/scani-oss/commit/612cfafad7b58bac1e2141872e960280156a7e02))
* **transfers:** the nightly matcher may not claim a row a person authored ([d16dc35](https://github.com/MGrin/scani-oss/commit/d16dc3585f7eacdb68ff1cd37ddbe7be6df286ab))
* **type-check:** compile scripts/, which no workspace covered ([1e9659c](https://github.com/MGrin/scani-oss/commit/1e9659cc82c3f1644a01ffa0cd00d4017f00b080))

## [0.18.0](https://github.com/MGrin/scani-oss/compare/v0.17.1...v0.18.0) (2026-08-25)


### Features

* **data-provider:** tell an explicitly-disabled cost control apart from an unset one (SC-582) ([#196](https://github.com/MGrin/scani-oss/issues/196)) ([a766740](https://github.com/MGrin/scani-oss/commit/a766740323081054dbd79a042c86f7626fdc09b5))
* **holdings:** record an inflow, outflow or transfer (SC-607) ([a6ee3cd](https://github.com/MGrin/scani-oss/commit/a6ee3cd16d3997ded5565cb943a6c61057720cdd))
* **oss:** add an advisory tier and make the guard prove it still works (SC-598) ([8b4da36](https://github.com/MGrin/scani-oss/commit/8b4da3639b6961eab858f8eae03abdd206c9f577))
* **oss:** refuse internal references in content bound for the public mirror (SC-598) ([7315db9](https://github.com/MGrin/scani-oss/commit/7315db9be6113c9276ae7976cfbf750959689042))
* **tokens:** give decimals a named authority, and NULL where none answered (SC-544) ([7614771](https://github.com/MGrin/scani-oss/commit/761477143324f3e2ddbadcb80f82c13d925fac93))


### Bug Fixes

* **cloud-api:** scope storage and email to internal keys ([c30588c](https://github.com/MGrin/scani-oss/commit/c30588cf511ffd49364701392fe3d61edec100d8))
* **docs:** stop the docs site linking to a repository readers cannot open (SC-589) ([ae3bcb3](https://github.com/MGrin/scani-oss/commit/ae3bcb30bee80a52fa7254b6e217f3e2c749a92e))
* **holdings:** a balance edit may only open a destination, not name one ([990be97](https://github.com/MGrin/scani-oss/commit/990be970a8fd6654317110a72823a4f14f5cb41d))
* **holdings:** an untouched date field means now, not the start of the day ([#207](https://github.com/MGrin/scani-oss/issues/207)) ([ab213bc](https://github.com/MGrin/scani-oss/commit/ab213bc347acc849f7c00e3910852a908dab5c28))
* **holdings:** cap the synthesized opening at the balance it must explain (SC-613) ([0397b73](https://github.com/MGrin/scani-oss/commit/0397b73d101e806dbcfba219bb9093027ada2482))
* **holdings:** one manual balance edit asks one question ([01b966a](https://github.com/MGrin/scani-oss/commit/01b966afaac311f6111be8a16e44b785a871bc74))
* **holdings:** stamp a declared transfer's outflow, not just group it (SC-607) ([15a415f](https://github.com/MGrin/scani-oss/commit/15a415f84e929c0465c79bf97d04aff03feeaef8))
* **hooks:** invoke the staged-fixture guard the pre-commit hook already ships (SC-605) ([3b73e3f](https://github.com/MGrin/scani-oss/commit/3b73e3f53ae8db4a9259d9f8fb10cb22a33a5721))
* **port-holder:** sample docker twice, and only when it timed out (SC-591) ([#197](https://github.com/MGrin/scani-oss/issues/197)) ([376ba0a](https://github.com/MGrin/scani-oss/commit/376ba0a536340c650b87e51d411cebf2a9eb652a))
* **providers:** delete OPENAI_VISION_MODEL rather than wire it up (SC-588) ([00e686c](https://github.com/MGrin/scani-oss/commit/00e686cabf73972d1752cbe813a31e5881504bfe))
* **queue:** name Postgres in the enqueue timeout and re-size the bound (SC-578) ([fc5cee2](https://github.com/MGrin/scani-oss/commit/fc5cee21eb7ae5752a426035c4e43c25840dc711))
* **tests:** journal tracked-source mutations so a killed run repairs itself (SC-601) ([4c504fd](https://github.com/MGrin/scani-oss/commit/4c504fd80576158908922f6cd5130b008236056d))
* **tests:** read the journal's target through ENOENT, not existsSync (SC-601) ([7e9d534](https://github.com/MGrin/scani-oss/commit/7e9d5341043f653487bdc9bb8787e0ef44d19ff2))
* **tests:** sweep a killed run's staged fixture before writing a new one (SC-596) ([05cfb70](https://github.com/MGrin/scani-oss/commit/05cfb704266210bed0e08299918f88d28639d84e))


### Performance Improvements

* **tests:** cut PnLQuality fixture from 35 round trips per test to 13 (SC-594) ([#198](https://github.com/MGrin/scani-oss/issues/198)) ([ab213bc](https://github.com/MGrin/scani-oss/commit/ab213bc347acc849f7c00e3910852a908dab5c28))

## [0.17.1](https://github.com/MGrin/scani-oss/compare/v0.17.0...v0.17.1) (2026-08-22)


### Bug Fixes

* **dev:** give each checkout its own stack, not the one next door (SC-497) ([83bb1dc](https://github.com/MGrin/scani-oss/commit/83bb1dcdc837ea74cec6415759dabde00c54ede4))
* **v3:** name the verb when a capture form's submit fails (SC-529) ([216245b](https://github.com/MGrin/scani-oss/commit/216245b3c341222ae9120dc819c82440c7664529))

## [0.17.0](https://github.com/MGrin/scani-oss/compare/v0.16.0...v0.17.0) (2026-08-22)


### Features

* **oss:** refuse a mirror-bound commit carrying private-only paths (SC-569) ([e28d6cc](https://github.com/MGrin/scani-oss/commit/e28d6ccaab75725726445ae1689c28cc11be7215))


### Bug Fixes

* **oss:** move orphanable ignore rules to the root as globs (SC-577) ([95f5fce](https://github.com/MGrin/scani-oss/commit/95f5fceeb6e0896a283b385ca966a501562bdfe7))
* **oss:** replace machine-specific paths in two test fixtures (SC-566) ([ba10ab9](https://github.com/MGrin/scani-oss/commit/ba10ab9d239d93f6df16034f9d08d7523ac6cddb))
* **v3:** make the balance-review card readable on a phone (SC-576) ([7c79fc0](https://github.com/MGrin/scani-oss/commit/7c79fc06dad9d3a86dbd87327d28351a1d086a3e))

## [0.16.0](https://github.com/MGrin/scani-oss/compare/v0.15.0...v0.16.0) (2026-08-22)


### Features

* **holdings:** let a pot be named after it exists (SC-564) ([ea4f2b5](https://github.com/MGrin/scani-oss/commit/ea4f2b5f8beea86c582516446c1e6f93456d307d))


### Bug Fixes

* **holdings:** reconcile hidden holdings in the user-wide pass (SC-502) ([42066e0](https://github.com/MGrin/scani-oss/commit/42066e08ca654853dbed477d994156f5bf20a582))
* **holdings:** send the balance whole, and say "&lt; 0.00000001" not "0" (SC-567) ([5a006ab](https://github.com/MGrin/scani-oss/commit/5a006abd19776d91fe4a12475810a8d64c5eddad))
* **holdings:** show the pot name in the desktop table too (SC-564) ([d21d588](https://github.com/MGrin/scani-oss/commit/d21d588979d2e0ba5382688c316578952b38575a))
* **holdings:** stop the balance editor destroying a dust balance (SC-567) ([5a006ab](https://github.com/MGrin/scani-oss/commit/5a006abd19776d91fe4a12475810a8d64c5eddad))
* **jobs:** stop telling a reader to check details that are not on the page (SC-554) ([5841793](https://github.com/MGrin/scani-oss/commit/5841793dacccfc2f6103499ecf265ce61f909e61))
* **self-host:** serve the nine security headers the nginx image never sent (SC-561) ([050fbc6](https://github.com/MGrin/scani-oss/commit/050fbc6304a5edec1660cd046877977783fe9010))

## [0.15.0](https://github.com/MGrin/scani-oss/compare/v0.14.1...v0.15.0) (2026-08-22)


### Features

* **docs:** derive docs:check lists from git, and add three checks (SC-170) ([b90e3a8](https://github.com/MGrin/scani-oss/commit/b90e3a8db29aaf12e69d9650329e2a74ce425de5))
* **holdings:** manual balance edits become transactions, not performance (SC-510) ([16d92bd](https://github.com/MGrin/scani-oss/commit/16d92bd8792403afedc5df4ca630f337ff4f4113))
* **icons:** proxy institution favicons instead of calling Google (SC-208) ([f64b376](https://github.com/MGrin/scani-oss/commit/f64b3764cc0e2f6e023f4360101a693e2133f253))
* **providers:** say at boot which providers came up without a key (SC-536) ([079d8d2](https://github.com/MGrin/scani-oss/commit/079d8d272c75e83050e91fa1cf65f199fc4e1f6f))
* **queue:** move BullMQ from Redis to the Postgres backend (SC-518) ([1c117c4](https://github.com/MGrin/scani-oss/commit/1c117c4ac8e9aafc8828bceca229166aeadfb873))
* **queue:** upgrade BullMQ 5.77.3 -&gt; 6.2.0, still on Redis (SC-518) ([7a33953](https://github.com/MGrin/scani-oss/commit/7a3395304ed4857bd8d87326695142707eb281fd))
* **review:** ask what an unexplained balance change was (SC-501) ([a50b3be](https://github.com/MGrin/scani-oss/commit/a50b3befa1f0c7abf51f55026b1fa6c50f445a1b))


### Bug Fixes

* **compose:** route migrate through db:migrate so the queue schema is created ([3b11e33](https://github.com/MGrin/scani-oss/commit/3b11e333511a9b247379b6eb9e2e21a15146ea1d))
* **deps:** deps:unused can see an unused file ([8c28d67](https://github.com/MGrin/scani-oss/commit/8c28d67fc9cf3b7331ce94c8ed75108b5bba36b8))
* **docker:** drop the bullmq SQL copy from data-provider — it has no queue ([25b7bb9](https://github.com/MGrin/scani-oss/commit/25b7bb911d1fda49e386cba5c7e328db7b803174))
* **docker:** reconcile docker-readmes against the published image set ([b9cdff4](https://github.com/MGrin/scani-oss/commit/b9cdff4802247d5395020b0d87386b66c73daa96))
* **docker:** ship BullMQ's Postgres SQL beside the compiled binary (SC-518) ([c29dc75](https://github.com/MGrin/scani-oss/commit/c29dc753a838de057ede46e80602f98308c5ce74))
* **docs:** a generated changelog entry is a quotation, not a claim (SC-556) ([ae39605](https://github.com/MGrin/scani-oss/commit/ae39605b956b6a516f46f668bc37ef0f2e83e260))
* **docs:** compile every .mdx page in docs:check ([9cc8960](https://github.com/MGrin/scani-oss/commit/9cc8960514f31610ff1ffe36929a953e7a9660fb))
* **docs:** keep the migrate description inside Docker Hub's 100-char cap ([ac1b64d](https://github.com/MGrin/scani-oss/commit/ac1b64d21f4bc5a83c54619960fa5bbb0fce8b16))
* **e2e:** a spec path handed to test:e2e is a path, not a project (SC-533) ([4bd8e4d](https://github.com/MGrin/scani-oss/commit/4bd8e4d2cf7e79474ce3cab43c739b9a9a78a978))
* **e2e:** let waitForJob outlive the test budget so its message can be printed (SC-498) ([28fd19a](https://github.com/MGrin/scani-oss/commit/28fd19a7025e5f7f678ee9790913f8b74127dd21))
* **http-fetch:** the DNS step was outside every timeout, on the OG path too (SC-208) ([fbe0ac0](https://github.com/MGrin/scani-oss/commit/fbe0ac0f0a7dcef0ad02ad9785dd6a0ac5250f91))
* **icons:** an unresolvable API base must be a letter tile, not a thrown render (SC-208) ([de95ea1](https://github.com/MGrin/scani-oss/commit/de95ea12cf24e92155390f8777ab033813d81834))
* **icons:** bound the whole icon resolve, not just its fetches (SC-208) ([39d3cbe](https://github.com/MGrin/scani-oss/commit/39d3cbe5dfbfe00dfc109d575cddb8bd9801298f))
* **jobs:** the owner sees only what somebody wrote for them (SC-551) ([b439a69](https://github.com/MGrin/scani-oss/commit/b439a691991c435bda91bc47b36ec2c8691c56dc))
* **migrate-image:** apply the queue schema, not just Drizzle (SC-535) ([7d16f67](https://github.com/MGrin/scani-oss/commit/7d16f6766d6a92f021839e364362ca7162c5fb8a))
* **queue:** bound queue.add so a dead Redis fails the enqueue instead of hanging (SC-523) ([3f0414d](https://github.com/MGrin/scani-oss/commit/3f0414dba918eb161aaed6819746953558cf6652))
* **queue:** make the queue-schema migration concurrency-safe (SC-518) ([4cbb419](https://github.com/MGrin/scani-oss/commit/4cbb419431dfa26e1b44f46990886390e08d05c1))
* **release:** bound the commit walk, or 0.15.0 comes out as 0.4.0 (SC-540) ([f7d2011](https://github.com/MGrin/scani-oss/commit/f7d20112790e4bc84dd4e3bce2823cd98c3378dd))
* **review:** three defects the browser found, that no check could (SC-501) ([8ffec73](https://github.com/MGrin/scani-oss/commit/8ffec7328714c7cbcefbe26cab3a84861cea72bd))
* **ui:** the mark comment points at a directory this repo does not have (SC-538) ([dc24713](https://github.com/MGrin/scani-oss/commit/dc24713f9fa27a57bdba07321b0738ef1d69fb2a))
* **v3:** name the unit on a holding's amount, and lead an account row to its holdings (SC-559, SC-560) ([d97ce8b](https://github.com/MGrin/scani-oss/commit/d97ce8b3ffce855f27bac7a4e9f9b1fb691050a7))
* **v3:** show the sentence somebody wrote, not "Unknown error" (SC-551) ([8c6f113](https://github.com/MGrin/scani-oss/commit/8c6f113be5e16aea2b846759b111dffdde22fa92))
* **visual:** match the mark on every deployment the comment claims (SC-208) ([4c5bbae](https://github.com/MGrin/scani-oss/commit/4c5bbaef4d090d3570823c031a80c7212ce4061f))
* **worker:** use the lock boot configures in both processors (SC-550) ([535b10e](https://github.com/MGrin/scani-oss/commit/535b10eba9dabe5e1cd3b23ae2c85442eb951940))
* **worktree:** a path that does not exist is not a checkout (SC-563) ([21e786f](https://github.com/MGrin/scani-oss/commit/21e786f42911260862eab6d9d2987cf9c24f7505))
* **worktree:** honour a &lt;SERVICE&gt;_HOST_PORT the environment already set (SC-500) ([ee29f66](https://github.com/MGrin/scani-oss/commit/ee29f66b9ad77863380b142d210bc3862b1c322d))

## [0.14.1](https://github.com/MGrin/scani-oss/commit/9ddd39960cd6ef2df3f61e983a0a20ef78dfa12c) (2026-08-21)

Published to Docker Hub by hand from `scripts/publish-images-local.sh`, built from
[`9ddd399`](https://github.com/MGrin/scani-oss/commit/9ddd39960cd6ef2df3f61e983a0a20ef78dfa12c).
There is no `v0.14.1` git tag and release-please did not cut this release, so it has no
generated entry above.

`release-please-config.json` carries `bootstrap-sha: 9ddd39960cd6…` — this release's build
commit — so the next generated section covers only commits *after* it, and does not
re-list what these three sections already record. Without that, release-please finds no
release matching the manifest version, drops its stopping point, and walks the entire
history (measured: 393 commits, and it picked up a `Release-As: 0.4.0` footer from
2026-05-25). The setting only binds while no tag matches the manifest, so it stops having
any effect once `v0.15.0` exists.

Every published image records its own source commit, so this mapping is checkable rather
than asserted:

```
docker buildx imagetools inspect scani/frontend-app:0.14.1 --format '{{json .Image}}'
```

## [0.14.0](https://github.com/MGrin/scani-oss/commit/9c96e4cad5d1741d53288656151a3f972750dabd) (2026-08-21)

Published to Docker Hub by hand from `scripts/publish-images-local.sh`, built from
[`9c96e4c`](https://github.com/MGrin/scani-oss/commit/9c96e4cad5d1741d53288656151a3f972750dabd).
No `v0.14.0` git tag, no generated entry.

## [0.13.0](https://github.com/MGrin/scani-oss/commit/83d628d991e7043da5de374bea1a848e27f139bc) (2026-08-20)

Published to Docker Hub by hand from `scripts/publish-images-local.sh`, built from
[`83d628d`](https://github.com/MGrin/scani-oss/commit/83d628d991e7043da5de374bea1a848e27f139bc).
No `v0.13.0` git tag, no generated entry.

These three releases were published while GitHub Actions was billing-blocked and the
tag-driven `docker-publish.yml` could not run. They are recorded here rather than tagged
retroactively: a `v0.13.0` tag today would fire `docker-publish.yml`, rebuild 0.13.0 from
a different commit under a tag people have already pulled, and move `:latest` backwards.

## [0.12.0](https://github.com/MGrin/scani-oss/compare/v0.11.0...v0.12.0) (2026-08-12)


### Features

* **ai:** carry the invoice schema through the cloud AI path ([0a5265f](https://github.com/MGrin/scani-oss/commit/0a5265fabbed65bdfd7cc35162cf583c474b37d6))
* **app:** a Files page listing every uploaded file ([b199e34](https://github.com/MGrin/scani-oss/commit/b199e348bf37d7b9861a77a52f17cf6fecbbecc9))
* **app:** pre-fill a recurring payment from an approved invoice ([1f3ab22](https://github.com/MGrin/scani-oss/commit/1f3ab228e1867673a3ae6d2382449476c1640277))
* **app:** put Payments in the mobile tab bar, in place of Holdings ([a538809](https://github.com/MGrin/scani-oss/commit/a538809ab53972900af44a427ff60bccb349e374))
* backport the invoice→payment bridge, document lifecycle and Files page ([b7913a8](https://github.com/MGrin/scani-oss/commit/b7913a8fe58104c4257e15d764164fd09d628636))
* **documents:** extract paid status + billing period from invoices ([85ddb61](https://github.com/MGrin/scani-oss/commit/85ddb6149fdbecab4435eb6ab7b47ee77b7aeca8))
* **documents:** one row per uploaded file, for every purpose ([7db3a2e](https://github.com/MGrin/scani-oss/commit/7db3a2e2e3cae7957e7170165aa6d3a9c4541565))
* **documents:** re-parse a document with the current extractor ([cd0a017](https://github.com/MGrin/scani-oss/commit/cd0a017da1421ab9a55552f410864c0d07a7050e))
* **documents:** retain the uploaded file, and delete a document ([d8e57e7](https://github.com/MGrin/scani-oss/commit/d8e57e778aa6722f692647318a6ef15fcfa0b7ac))
* **payments:** bridge an approved invoice into a recurring payment ([0afc5a1](https://github.com/MGrin/scani-oss/commit/0afc5a166aff0fc50581587f679b10b943c6fea0))
* **providers:** move OpenAI to gpt-5.6-luna for both text and vision ([a9bf085](https://github.com/MGrin/scani-oss/commit/a9bf0854fe7e107a5e2981830d985d92d5de4865))


### Bug Fixes

* **documents:** keep a failed upload, and carry the user's filename ([12eaae6](https://github.com/MGrin/scani-oss/commit/12eaae6b8d863f04a7c2475e58abf1f99e1e0979))
* **documents:** let the invoice prompt replace the holdings schema ([b5517b7](https://github.com/MGrin/scani-oss/commit/b5517b7949c87d02e9ab3762606221eea16c6079))
* **documents:** route on the text a PDF yields, not a per-page OCR verdict ([56ca728](https://github.com/MGrin/scani-oss/commit/56ca7282ffe929adb047dfcd3d2d4291d66635cc))
* **documents:** wire the Files page to the API the backend actually built ([182bef2](https://github.com/MGrin/scani-oss/commit/182bef24eba1cc50cc4a51a97ab900f7ed57ec42))
* **e2e:** point globalSetup at the wait-for-stack script that exists ([e1467d0](https://github.com/MGrin/scani-oss/commit/e1467d0935944882c74a3555b58a4b2fae9e03d0))
* **e2e:** point globalSetup at the wait-for-stack script that exists ([30c8a55](https://github.com/MGrin/scani-oss/commit/30c8a5557bcb649719e3e909310ea7c65e400ea1))
* **e2e:** resolve the e2e root via import.meta.url, not import.meta.dir ([116148e](https://github.com/MGrin/scani-oss/commit/116148ed9db18869d97a8777990aaf7b8fd2c01e))
* **jobs:** let a parsed invoice be opened from its job page ([a7495ec](https://github.com/MGrin/scani-oss/commit/a7495ec123acf98f91441a2e833cf6449c231bb2))
* **payments:** keep settled occurrences on the schedule when it moves ([eda76f3](https://github.com/MGrin/scani-oss/commit/eda76f377ea04cb7f78ea301ce0f96db49a13d60))
* **payments:** read the extraction by id, and narrow its text columns ([820330d](https://github.com/MGrin/scani-oss/commit/820330dc73220d8ca178aa44323988b46434046a))
* **payments:** rewrite every derived row on a schedule change ([bba94cb](https://github.com/MGrin/scani-oss/commit/bba94cbdf6d97ab31061a646787885b4386fe114))
* **payments:** say how many payments exist, not just what's due ([e84dc6a](https://github.com/MGrin/scani-oss/commit/e84dc6aafbf16ccdada339e7ac5ce0e38de29f6f))
* **providers:** send a scanned PDF as a file part, not an image part ([90ec17d](https://github.com/MGrin/scani-oss/commit/90ec17dfbad9738254460ae77b63073a8eff0daa))
* **providers:** send the request shape gpt-5.6-luna actually accepts ([84f0218](https://github.com/MGrin/scani-oss/commit/84f02185e38d1d8b17cf6aa5975e58d285f5afd7))

## [0.11.0](https://github.com/MGrin/scani-oss/compare/v0.10.1...v0.11.0) (2026-08-11)


### Features

* **payments:** recurring bills and income, with invoice ingestion ([210b5b0](https://github.com/MGrin/scani-oss/commit/210b5b0a91790c7ac4ffa8e34eb9d63d790a931f))
* **payments:** recurring bills and income, with invoice ingestion ([7e6f888](https://github.com/MGrin/scani-oss/commit/7e6f888b1d92da6958fe265e211e13e99c517c96))

## [0.10.1](https://github.com/MGrin/scani-oss/compare/v0.10.0...v0.10.1) (2026-08-10)


### Bug Fixes

* **frontend:** drop aborted-fetch noise from Sentry across all engines ([00ed9e1](https://github.com/MGrin/scani-oss/commit/00ed9e1844e21cc95fedc05dd1d1b76e174d98cc))
* **frontend:** drop aborted-fetch noise from Sentry across all engines ([0ba7c74](https://github.com/MGrin/scani-oss/commit/0ba7c7497be65c7fd78d11dea8b9b8d816bb1ce0))

## [0.10.0](https://github.com/MGrin/scani-oss/compare/v0.9.4...v0.10.0) (2026-07-21)


### Features

* **accounts:** provider-driven account type, editable type, account-level "Sync now" ([#81](https://github.com/MGrin/scani-oss/issues/81)) ([92b4d22](https://github.com/MGrin/scani-oss/commit/92b4d220979369c5994d48692ee4eac8aa0a2119))


### Bug Fixes

* **logging:** correct prod log service labels; own env vars via config.ts loader ([16df0e1](https://github.com/MGrin/scani-oss/commit/16df0e161caf2a6a642dde4828e75557f380ead7))
* **logging:** prod service labels + config.ts env loader; sync CLAUDE.md layout ([699c6de](https://github.com/MGrin/scani-oss/commit/699c6deeb2c6bb7d13194e5241c3c37eee18fbfd))

## [0.9.4](https://github.com/MGrin/scani-oss/compare/v0.9.3...v0.9.4) (2026-07-20)


### Bug Fixes

* **providers:** drop IBKR short positions and margin-debt cash from balances ([3e578d5](https://github.com/MGrin/scani-oss/commit/3e578d588fbd31584fca0e3c94913c8cdb135638))
* **providers:** drop IBKR short positions and margin-debt cash from balances ([b1a903b](https://github.com/MGrin/scani-oss/commit/b1a903b6781e5113290f4e839c16df3be77d5ae5))

## [0.9.3](https://github.com/MGrin/scani-oss/compare/v0.9.2...v0.9.3) (2026-07-12)


### Bug Fixes

* **app:** don't double-toast mutation errors that have their own onError ([9a4f303](https://github.com/MGrin/scani-oss/commit/9a4f303a49cb59d8a332bbe8a0dff44d859f39c4))
* **app:** surface a toast on transient network errors instead of failing silently ([19ed56e](https://github.com/MGrin/scani-oss/commit/19ed56e4ba2ace624a85b165684fed67042ce8fa))
* **bybit:** chunk deposit/withdrawal queries into &lt;=30d windows ([be6f909](https://github.com/MGrin/scani-oss/commit/be6f9099209cbcdf192c5132f6b9c4f50d2aa4d9))


### Performance Improvements

* **token-prices:** DISTINCT ON latest-price lookup to avoid full scans ([f8c6734](https://github.com/MGrin/scani-oss/commit/f8c6734052df9eafb180974d61a37d54b1bf048e))

## [0.9.2](https://github.com/MGrin/scani-oss/compare/v0.9.1...v0.9.2) (2026-07-07)


### Bug Fixes

* **holdings:** stop balance sync from overwriting manual holdings ([d36a65e](https://github.com/MGrin/scani-oss/commit/d36a65e96ac3ced62bbf80937b7a9100125c9fd4))
* **holdings:** stop balance sync from overwriting manual holdings ([fdffdae](https://github.com/MGrin/scani-oss/commit/fdffdaef02af3cf2f0d33c0d05221668a06f488e))

## [0.9.1](https://github.com/MGrin/scani-oss/compare/v0.9.0...v0.9.1) (2026-07-05)


### Bug Fixes

* **observability:** stop Sentry floods from empty exchange links and bot 404s ([9087dc1](https://github.com/MGrin/scani-oss/commit/9087dc1f28c844e15ba9cc57e403485779a684c0))
* **observability:** stop Sentry floods from empty exchange links and bot 404s ([95e03ef](https://github.com/MGrin/scani-oss/commit/95e03ef91aead2d7695bbb50acb4a0ec301e51f4))

## [0.9.0](https://github.com/MGrin/scani-oss/compare/v0.8.0...v0.9.0) (2026-07-03)


### Features

* **admin:** move spend overrides + operator audit log into Postgres ([7fbab6e](https://github.com/MGrin/scani-oss/commit/7fbab6e4e61e52e077dc6d30a2a8f623219594c0))
* **admin:** move spend overrides + operator audit log into Postgres ([61f6201](https://github.com/MGrin/scani-oss/commit/61f620164a0b221e9bfccae42bac489ef90e504d))
* **queue:** embedded-Redis support + quarter-hour cadence for frequent jobs ([4fad732](https://github.com/MGrin/scani-oss/commit/4fad73280a60e71af28a7decfc55759097766a38))
* **queue:** embedded-Redis support + quarter-hour cadence for frequent jobs ([c9aa03d](https://github.com/MGrin/scani-oss/commit/c9aa03d939c3dd085990bf08adfe3ae183ea58c8))

## [0.8.0](https://github.com/MGrin/scani-oss/compare/v0.7.0...v0.8.0) (2026-07-02)


### Features

* **pricing:** homoglyph scam detection + intraday-price downsampling job ([73edcf3](https://github.com/MGrin/scani-oss/commit/73edcf3817796426c06eb8ef613e40039ec83bae))
* **pricing:** homoglyph scam detection + intraday-price downsampling job ([63c7e3d](https://github.com/MGrin/scani-oss/commit/63c7e3d6292215aa2f27e311abb4db26f07992f2))

## [0.7.0](https://github.com/MGrin/scani-oss/compare/v0.6.0...v0.7.0) (2026-06-27)


### Features

* **transactions:** recurring daily transaction-sync job ([32619a0](https://github.com/MGrin/scani-oss/commit/32619a07ff446016ecd8ca7c3bd05e8b2c866240))

## [0.6.0](https://github.com/MGrin/scani-oss/compare/v0.5.2...v0.6.0) (2026-06-27)


### Features

* **app:** show last-synced time + stale badge per account ([c24391d](https://github.com/MGrin/scani-oss/commit/c24391d7db21b2974a9249f9d88cfda900119b72))
* **domain:** findSyncableInstitutions — capability/type driven sync selection ([a5e28b0](https://github.com/MGrin/scani-oss/commit/a5e28b05c37d1621e1a5659c8b705b921aa1ea72))
* **worker:** stale-sync probe → Sentry alert for silently-stalled integrations ([ac80ccd](https://github.com/MGrin/scani-oss/commit/ac80ccde3aacd9a320b80629e2fb944af3d42554))


### Bug Fixes

* **import:** make markCredentialFailed fully best-effort + real success-path test ([78f34e3](https://github.com/MGrin/scani-oss/commit/78f34e3ebcf86b04137884e66364a7fc35613701))
* **import:** mark credential failed + Sentry on terminal exchange-import failure ([4bccf3f](https://github.com/MGrin/scani-oss/commit/4bccf3f6e1fe89f044a19783fa2183154fa886ad))
* **queue:** give repeatable jobs attempts+backoff so transient DB drops don't dead-letter ([6f70ea8](https://github.com/MGrin/scani-oss/commit/6f70ea85d7490778811258d836918ec261865cf6))
* **sync:** select sync institutions via registry capability, not name list ([c72ff1f](https://github.com/MGrin/scani-oss/commit/c72ff1f4b9b41f97b4be28413b1feac2e7ccece8))
* **ui:** make PWA detection SSR-safe in PullToRefresh ([a1783d1](https://github.com/MGrin/scani-oss/commit/a1783d1b7437114c889978b3d0be9c125640fe34))
* **ui:** make PWA detection SSR-safe in PullToRefresh ([acb569c](https://github.com/MGrin/scani-oss/commit/acb569ce57fbd75ea8a4ed3f8abb3ad9e84180bc))

## [0.5.2](https://github.com/MGrin/scani-oss/compare/v0.5.1...v0.5.2) (2026-05-31)


### Bug Fixes

* **app:** redirect to app when already signed in on the /auth screen ([ed4f4e5](https://github.com/MGrin/scani-oss/commit/ed4f4e5779c579c549d63892c9bbe2e4583e7221))
* **app:** redirect to app when already signed in on the /auth screen ([2344079](https://github.com/MGrin/scani-oss/commit/2344079b09af96042d0bb4086c7a8f8c9317d6ac))

## [0.5.1](https://github.com/MGrin/scani-oss/compare/v0.5.0...v0.5.1) (2026-05-27)


### Bug Fixes

* **deps:** pin @sinclair/typebox ^0.34 in api + data-provider ([5bd0ba9](https://github.com/MGrin/scani-oss/commit/5bd0ba9aaa107bbe39d51cf7c2efce9af0a69945))
* **deps:** pin @sinclair/typebox ^0.34 in api + data-provider ([5f3f544](https://github.com/MGrin/scani-oss/commit/5f3f544ca2154a62a1d5c083c768dc9d41748e09))
* **docker:** pin bun install to --linker=hoisted in service builds ([cc45a95](https://github.com/MGrin/scani-oss/commit/cc45a95df41a2c082b33b5812b38206b7c2aefdf))
* **docker:** pin bun install to --linker=hoisted in service builds ([d94e54b](https://github.com/MGrin/scani-oss/commit/d94e54b3eda90633717e8a4e3029a9f75235c07f))

## [0.5.0](https://github.com/MGrin/scani-oss/compare/v0.4.0...v0.5.0) (2026-05-26)


### Features

* **data-provider:** STUB_AI=1 env mode for deterministic screenshot-parse ([3aab1dc](https://github.com/MGrin/scani-oss/commit/3aab1dc2b1cd9143e9b380ab49debe0b10c34cfc))
* **e2e:** browser-driven end-to-end test suite with Playwright ([e9b36ee](https://github.com/MGrin/scani-oss/commit/e9b36ee2d6e332562f46bfde50e18a9cef296b1d))
* **e2e:** mailpit/db/stack-readiness helpers + globalSetup ([24c9553](https://github.com/MGrin/scani-oss/commit/24c95534b8c55cc6bb0a9769c23d5ea88cbd3300))
* **e2e:** mode A/B orchestrator for bun test:e2e ([b1313c9](https://github.com/MGrin/scani-oss/commit/b1313c9efd750c0b3454253854b595be9faf19aa))
* **e2e:** scaffold @scani/e2e workspace with Playwright config ([f0b4cc9](https://github.com/MGrin/scani-oss/commit/f0b4cc9953794ad2577ce3e18f4026de31cd5f06))
* **e2e:** signIn fixture + OTP sign-in spec ([80adb5b](https://github.com/MGrin/scani-oss/commit/80adb5bc2029b9ad39e8de94cabe219ae3e99b47))
* **shared:** add safeExternalUrl URL-scheme guard ([0da2a6c](https://github.com/MGrin/scani-oss/commit/0da2a6cdca922ab22a8f674596f9cb130416f33a))


### Bug Fixes

* **api:** apply signup limiter to change-email + change-password (L4) ([20cc310](https://github.com/MGrin/scani-oss/commit/20cc3101d702296e8dbe7366998389de47ba94bd))
* **api:** disable Better-Auth password endpoints (unused, OTP-only UX) ([b9a2151](https://github.com/MGrin/scani-oss/commit/b9a21517dc9211bdb7c66be7fbe1f96feb93a229))
* **api:** hash magic-link tokens and OTPs in DB (M1) ([0496481](https://github.com/MGrin/scani-oss/commit/04964816d9b8a1cc664d9ca66dd63b47b44621d7))
* **api:** per-user rate limit on sessions.revoke + revokeOthers (M3) ([741441a](https://github.com/MGrin/scani-oss/commit/741441a4e5c4e25d85dcf93e43f1b6c1c5461c2e))
* **api:** require fresh session (5min) for change-email/password (L5) ([05a079d](https://github.com/MGrin/scani-oss/commit/05a079daffcf252225df76bf9b56a13605a439f5))
* **api:** tighten session cookie to SameSite=Strict (M4) ([cd684c5](https://github.com/MGrin/scani-oss/commit/cd684c5640ae888d6205e2c8165f57f1c1edb61d))
* **data-provider:** mirror H1+M1 to cloud auth (disable password endpoints, hash tokens) ([8ea2a64](https://github.com/MGrin/scani-oss/commit/8ea2a64a9ea5ac29acded1c0fa052debe16647b6))
* **e2e:** address CI failures + CodeQL findings ([8343ea6](https://github.com/MGrin/scani-oss/commit/8343ea68ec3942470a01c6876e8989d43a74b960))
* **e2e:** de-flake custom-institution-add spec (institution name overflow) ([ddb1261](https://github.com/MGrin/scani-oss/commit/ddb1261c3eeac496a2688092bbea67aa7c38d947))
* **e2e:** drop unused @scani/shared + stub scripts/run.ts for knip ([5a11ad5](https://github.com/MGrin/scani-oss/commit/5a11ad5def3e1c1e183f424835a7dd5b1afa277b))
* **e2e:** pin COMPOSE_PROJECT_NAME in CI + use API_BASE_URL consistently ([506314a](https://github.com/MGrin/scani-oss/commit/506314ac77e26ccff8db7e1332974e28591d6d87))
* **frontend:** drop Sentry tracing+replay integrations (CSP eval block) ([4ca34cb](https://github.com/MGrin/scani-oss/commit/4ca34cb1e05b8514ac0a8566dad76573ac98a165))
* **frontend:** guard institution.website href against javascript: URIs ([273da39](https://github.com/MGrin/scani-oss/commit/273da3909805211de64bd45db6e6181f802f4426))
* **frontend:** guard instructions.docsUrl href against javascript: URIs ([61ab81d](https://github.com/MGrin/scani-oss/commit/61ab81df4bc82be1e164ac7f43d287f053ca13b5))
* **frontend:** mirror backend Permissions-Policy / COOP / CORP on SPA ([ca12eff](https://github.com/MGrin/scani-oss/commit/ca12effa1d9fba6e918139abf2cb5744c344db22))
* **security:** explicit scrypt params N=2^15 (M6) ([5030e72](https://github.com/MGrin/scani-oss/commit/5030e726e1515cbc0112aaeb46d70e1282067b1d))
* **shared:** remove duplicate @scani/shared/utils/encryption module (H4) ([51b39db](https://github.com/MGrin/scani-oss/commit/51b39dbbc69399669c3c2c5dc8306cd223779df7))
* **test:** scope root bun test to backend+frontend, exclude apps/e2e ([e1aab59](https://github.com/MGrin/scani-oss/commit/e1aab59c031c38245f771890a459f831bfe6d609))

## [0.4.0](https://github.com/MGrin/scani-oss/compare/v0.3.0...v0.4.0) (2026-05-25)


### Bug Fixes

* post-OSS-readiness-audit blockers (X-1, X-4) ([d8ed7a4](https://github.com/MGrin/scani-oss/commit/d8ed7a495e070a07b6925b0d0697fe952c892cc8))
* **X-1:** use Bun.env to defeat compile-time NODE_ENV substitution ([bae8eaa](https://github.com/MGrin/scani-oss/commit/bae8eaafec11746fc98fd90e4de7f1ef202a78d7))


### Miscellaneous Chores

* release as 0.4.0 ([ebef313](https://github.com/MGrin/scani-oss/commit/ebef31325380585b7f4b953401eeee6b13beb3d1))

## [0.3.0](https://github.com/MGrin/scani-oss/compare/v0.2.2...v0.3.0) (2026-05-25)


### Features

* **readme,docs:** add social links for [@scani](https://github.com/scani)_xyz and [@scani](https://github.com/scani).xyz ([aa97415](https://github.com/MGrin/scani-oss/commit/aa9741504eedd90e1b8a2da68225c7ac1a4440ae))
* **readme,docs:** add social links for [@scani](https://github.com/scani)_xyz and [@scani](https://github.com/scani).xyz ([1c11350](https://github.com/MGrin/scani-oss/commit/1c113504245a224d5a66b4a8189ef46d64ceade8))


### Bug Fixes

* **ci:** sync-readmes skips missing Docker Hub repos; drop stale sha tag docs ([c45813d](https://github.com/MGrin/scani-oss/commit/c45813d5acdee6184a55f5eb5f401a62e6eae7e3))
* **ci:** sync-readmes tolerates missing repos + drops stale sha tag docs ([9cdcd6d](https://github.com/MGrin/scani-oss/commit/9cdcd6dc18c21968bfdecdb87157fdd9a7a50118))
* **distribution:** make tier-1 paths actually work ([6bb513f](https://github.com/MGrin/scani-oss/commit/6bb513ffc48cd81f40a7149949cc44e028aad742))
* **distribution:** make tier-1 paths actually work ([8363a80](https://github.com/MGrin/scani-oss/commit/8363a8089e81f1e925352beae8f57e37fc441cb0))
* **N-1:** defeat bun --compile NODE_ENV build-time inlining ([5395dcb](https://github.com/MGrin/scani-oss/commit/5395dcb91b88a745c53ce29bc3818512cc1567ef))
* **N-1:** remove deprecated isProduction const, use isNodeEnvProduction() everywhere ([0faae56](https://github.com/MGrin/scani-oss/commit/0faae56fdf8c19dc4e025763d16ab16ade4a4dae))
* **N-2:** make every dev-compose host port env-overridable ([6c48131](https://github.com/MGrin/scani-oss/commit/6c481319f64732fb28f878beb07836bfdc69d4c7))
* **N-3:** add dev:worker / dev:data-provider scripts, fix PORT collision ([695e8d6](https://github.com/MGrin/scani-oss/commit/695e8d6236b1d522be11de765945a8fabb092394))
* **N-6:** slim scani/migrate image via bun --compile ([bb43b63](https://github.com/MGrin/scani-oss/commit/bb43b6380423508dc285c392f57348924438c761))
* **N-7:** unify api Dockerfile port to 3001 + /readyz healthcheck ([30b15a0](https://github.com/MGrin/scani-oss/commit/30b15a0f10145c4d677ef1f76f20881d36985281))
* **pnl:** cover Binance Funding + P2P, realize PnL on unlinked exits ([5453982](https://github.com/MGrin/scani-oss/commit/54539826700dacb29edd8fedbcecf912e580c0b1))

## [0.2.2](https://github.com/MGrin/scani-oss/compare/v0.2.1...v0.2.2) (2026-05-23)


### Bug Fixes

* **docker:** set NODE_ENV=production in the build stage so bun-build inlines correctly ([0ef9485](https://github.com/MGrin/scani-oss/commit/0ef9485aba4f57890d1404fd1743afd1229d994d))
* **docker:** set NODE_ENV=production in the build stage so bun-build inlines correctly ([1852477](https://github.com/MGrin/scani-oss/commit/185247736e2a44b82c64d205c0e1f4c257740f2d))

## [0.2.1](https://github.com/MGrin/scani-oss/compare/v0.2.0...v0.2.1) (2026-05-23)


### Bug Fixes

* **security:** bound regex quantifiers to close polynomial-redos alerts ([ce1a30d](https://github.com/MGrin/scani-oss/commit/ce1a30d97b9d885028e6ce684e0853585fc29f7f))
* **security:** bound regex quantifiers to close polynomial-redos alerts ([7d6e988](https://github.com/MGrin/scani-oss/commit/7d6e98802c9349f3e6353f839158d151023f78d3))

## [0.2.0](https://github.com/MGrin/scani-oss/compare/v0.1.1...v0.2.0) (2026-05-23)


### Features

* **frontend:** community translations via i18n ([6c351e2](https://github.com/MGrin/scani-oss/commit/6c351e2f010e28107972d57119866799bb806ac4))

## [0.1.1](https://github.com/MGrin/scani-oss/compare/scani-v0.1.0...scani-v0.1.1) (2026-05-23)


### Bug Fixes

* treat empty-string SENTRY_DSN / optional URL env vars as unset ([d29495d](https://github.com/MGrin/scani-oss/commit/d29495de81f05e2809eef41466e7b46f5dc2f2e5))
* treat empty-string SENTRY_DSN / optional URL env vars as unset ([a0e8565](https://github.com/MGrin/scani-oss/commit/a0e85656136b034260e819adc3ddf9af46664a13))
