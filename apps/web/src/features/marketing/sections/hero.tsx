import { Button } from '@saas/ui'
import { Link } from '@tanstack/react-router'
import { m } from '../../../paraglide/messages.js'
import { PRICING_MODE } from '../pricing-mode.ts'

export function Hero() {
  return (
    <section className="py-24">
      <div className="mx-auto grid max-w-3xl justify-items-center gap-6 px-4 text-center md:px-8">
        <span className="rounded-full border px-3 py-1 text-muted-foreground text-caption">
          {m.marketing_hero_badge()}
        </span>
        <h1 className="font-bold text-hero tracking-tight">{m.marketing_hero_title()}</h1>
        <p data-testid="tagline" className="text-heading text-muted-foreground">
          {m.marketing_hero_subtitle()}
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <Button asChild size="lg">
            <Link to="/register" data-link-zone="action">
              {m.marketing_hero_cta_primary()}
            </Link>
          </Button>
          {PRICING_MODE && (
            <Button asChild size="lg" variant="outline">
              {/* 首页的价格区只在收费时有；预告价格只在定价页 */}
              {PRICING_MODE === 'live' ? (
                <a href="#pricing">{m.marketing_hero_cta_secondary()}</a>
              ) : (
                <Link to="/pricing">{m.marketing_hero_cta_secondary()}</Link>
              )}
            </Button>
          )}
        </div>
      </div>
    </section>
  )
}
