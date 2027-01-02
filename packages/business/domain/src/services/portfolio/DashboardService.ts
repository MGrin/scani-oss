import type { Holding, Token } from '@scani/db/schema';
import Decimal from 'decimal.js';
import { Container, Service } from 'typedi';
import { extractPriceMap } from '../../lib/price-map';
import { getOrComputeFromCache } from '../../lib/request-cache';
import { AccountRepository } from '../../repositories/AccountRepository';
import { GroupRepository } from '../../repositories/GroupRepository';
import { HoldingRepository } from '../../repositories/HoldingRepository';
import { HoldingTransactionRepository } from '../../repositories/HoldingTransactionRepository';
import { VaultRepository } from '../../repositories/VaultRepository';
import { BaseService } from '../BaseService';
import { HouseholdAccessService } from '../household/HouseholdAccessService';
import { AssetAllocationService } from './AssetAllocationService';
import { measureOverview, type OverviewObserver, observeOverview } from './overview-observation';
import {
  PortfolioValuationService,
  type PortfolioValueResult,
  type RequestCache,
} from './PortfolioValuationService';

type HoldingWithDetails = {
  holding: Holding;
  token: Token & { typeCode: string; typeName: string };
  account: {
    id: string;
    name: string;
    institutionId: string;
    typeCode: string;
    typeName: string;
  };
  institution: {
    id: string;
    name: string;
    website: string | null;
    typeCode: string;
    typeName: string;
  };
};

export interface DashboardOverview {
  portfolioValue: {
    totalValue: string;
    baseCurrency: string;
  };
  counts: {
    institutions: number;
    accounts: number;
    holdings: number;
  };
  /**
   * Whether each Home tile that can be absent has anything to show (SC-1773),
   * so Home leaves an empty tile out from its first frame rather than drawing
   * its skeleton and removing it when the tile's own query answers. Each is a
   * `LIMIT 1` probe, never the tile's computation. Debt needs none: it is
   * `assetAllocation.totalDebt` below.
   */
  presence: {
    groups: boolean;
    vaults: boolean;
    /** Any asset account in a tax wrapper: the gains-by-wrapper tile. */
    wrapped: boolean;
    /** Any income row at all; `true` does not promise one in the tile's window. */
    income: boolean;
    /** Returns has nothing to measure without a base currency. */
    returns: boolean;
    /** In a household: the row above the tiles, which pushed them down 74 px
     *  when its own query answered after the page had shown (SCANI-152). */
    household: boolean;
  };
  topHoldings: Array<{
    id: string;
    symbol: string;
    name: string;
    balance: string;
    value: string;
    currentPrice: string;
    tokenType: string;
    tokenTypeCode: string;
    accountId: string;
    accountName: string;
    accountTypeCode: string;
    institutionId: string;
    institutionName: string;
    institutionWebsite?: string;
  }>;
  /**
   * Asset allocation by token type (default dimension)
   * Included to avoid a separate API call on dashboard load
   */
  assetAllocation: {
    items: Array<{
      id: string;
      code: string;
      name: string;
      value: string;
      percentage: string;
    }>;
    totalDebt: string;
    totalValue: string;
    baseCurrency: string;
  };
}

@Service()
export class DashboardService extends BaseService {
  private readonly portfolioService = Container.get(PortfolioValuationService);
  private readonly holdingRepository = Container.get(HoldingRepository);
  private readonly assetAllocationUseCase = Container.get(AssetAllocationService);
  private readonly groupRepository = Container.get(GroupRepository);
  private readonly vaultRepository = Container.get(VaultRepository);
  private readonly accountRepository = Container.get(AccountRepository);
  private readonly holdingTransactionRepository = Container.get(HoldingTransactionRepository);
  private readonly householdAccess = Container.get(HouseholdAccessService);

  constructor() {
    super('DashboardService');
  }

  /**
   * Get comprehensive dashboard overview for a user
   * Optimized with parallel queries and single joined query for holdings
   *
   * @param userId - The user's ID
   * @param userBaseCurrencyId - Optional user's base currency ID
   * @param requestCache - Optional cache from tRPC context for deduplication
   */
  async getDashboardOverview(
    userId: string,
    userBaseCurrencyId?: string,
    requestCache?: RequestCache,
    observer?: OverviewObserver
  ): Promise<DashboardOverview> {
    this.logger.debug({ userId }, 'Fetching dashboard overview');

    // PERFORMANCE FIX: Use request cache for holdings to avoid duplicate fetches
    // Holdings are also fetched in AssetAllocationService, so cache them
    const holdingsCacheKey = `holdings:${userId}:complete`;

    // Parallel fetch: portfolio value and holdings with complete details (with caching)
    const [portfolioValue, holdingsWithDetails, presence] = await Promise.all([
      measureOverview(
        'portfolio',
        () =>
          this.portfolioService.getUserPortfolioValue(
            userId,
            userBaseCurrencyId,
            undefined,
            requestCache,
            false,
            observer
          ),
        observer
      ),
      measureOverview(
        'details',
        () =>
          getOrComputeFromCache(requestCache, holdingsCacheKey, () =>
            this.holdingRepository.findByUserWithFullDetails(userId)
          ),
        observer
      ),
      measureOverview('presence', () => this.getTilePresence(userId, userBaseCurrencyId), observer),
    ]);

    const composeStart = observer ? performance.now() : 0;
    try {
      // Filter active holdings for counts (exclude inactive holdings)
      const activeHoldings = holdingsWithDetails.filter((h) => h.holding.isActive);

      // Extract unique accounts and institutions from active holdings only
      const accountMap = new Map<string, { id: string; name: string; institutionId: string }>();
      const institutionSet = new Set<string>();

      activeHoldings.forEach(({ account, institution }) => {
        if (!accountMap.has(account.id)) {
          accountMap.set(account.id, account);
        }
        institutionSet.add(institution.id);
      });

      const counts = {
        institutions: institutionSet.size,
        accounts: accountMap.size,
        holdings: activeHoldings.length,
      };

      this.logger.debug({ userId, counts }, 'Counts calculated');

      // Parallel calculation: top holdings and default asset allocation (token_type)
      // Asset allocation reuses the already-fetched portfolio data
      const [topHoldings, assetAllocation] = await Promise.all([
        this.calculateTopHoldings(holdingsWithDetails, portfolioValue),
        this.assetAllocationUseCase.calculateFromFetchedData(
          userId,
          'token_type',
          portfolioValue,
          holdingsWithDetails
        ),
      ]);

      this.logger.debug(
        { userId, topHoldingsCount: topHoldings.length },
        'Top holdings calculated'
      );

      return {
        portfolioValue: {
          totalValue: portfolioValue.totalValue,
          baseCurrency: portfolioValue.baseCurrency,
        },
        counts,
        presence,
        topHoldings,
        assetAllocation,
      };
    } finally {
      if (observer)
        observeOverview(observer, {
          phase: 'compose',
          durationMs: performance.now() - composeStart,
        });
    }
  }

  private async getTilePresence(
    userId: string,
    userBaseCurrencyId: string | undefined
  ): Promise<DashboardOverview['presence']> {
    const [groups, vaults, wrapped, income, membership] = await Promise.all([
      this.groupRepository.hasActiveForUser(userId),
      this.vaultRepository.hasActiveForUser(userId),
      this.accountRepository.hasWrappedAssetAccount(userId),
      this.holdingTransactionRepository.hasIncomeForUser(userId),
      this.householdAccess.membershipOf(userId),
    ]);
    const returns = Boolean(userBaseCurrencyId);
    return {
      groups,
      vaults,
      wrapped,
      income: returns && income,
      returns,
      household: membership !== null,
    };
  }

  /**
   * Calculate top holdings from pre-fetched data
   */
  private async calculateTopHoldings(
    holdingsWithDetails: Array<HoldingWithDetails>,
    portfolioValue: PortfolioValueResult
  ): Promise<DashboardOverview['topHoldings']> {
    // Extract token prices using helper method
    const priceMap = extractPriceMap(portfolioValue);

    // Build holdings with values calculated individually. priceMap
    // contains only PRICEABLE tokens — an absent key means we couldn't
    // resolve the price, so the holding doesn't qualify for the
    // "top holdings" list. Skip it entirely rather than coerce its
    // price to '0', which would silently rank unpriceable holdings
    // alongside genuine zero-value ones.
    const holdingsWithValues = holdingsWithDetails
      .filter(({ holding }) => holding.isActive)
      .flatMap(({ holding, token, account, institution }) => {
        const currentPrice = priceMap.get(token.id);
        if (!currentPrice) return [];
        const balance = new Decimal(holding.balance);
        const value = balance.mul(new Decimal(currentPrice)).toString();
        return [
          {
            holding,
            token,
            account,
            institution,
            value,
            currentPrice,
          },
        ];
      })
      .filter((h) => new Decimal(h.value).greaterThan(0));

    // Sort and take top 5
    const topHoldings = holdingsWithValues
      .sort((a, b) => new Decimal(b.value).comparedTo(new Decimal(a.value)))
      .slice(0, 5)
      .map((h, index) => ({
        id: `${h.holding.id}-${index}`,
        symbol: h.token.symbol,
        name: h.token.name,
        balance: h.holding.balance,
        value: h.value,
        currentPrice: h.currentPrice,
        tokenType: h.token.typeName,
        tokenTypeCode: h.token.typeCode,
        accountId: h.account.id,
        accountName: h.account.name,
        accountTypeCode: h.account.typeCode,
        institutionId: h.institution.id,
        institutionName: h.institution.name,
        institutionWebsite: h.institution.website || undefined,
      }));

    return topHoldings;
  }
}
