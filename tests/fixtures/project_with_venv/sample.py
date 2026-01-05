class PriceCalculator:
    def calculate(self, items):
        # Lines intended for extraction:
        subtotal = sum(item.price for item in items)
        tax = subtotal * 0.08
        total = subtotal + tax
        return total

    def summarize(self, items):
        total = self.calculate(items)
        return f"Total: {total:.2f}"


def compute_discount(amount, rate=0.1):
    discounted = amount - (amount * rate)
    return discounted


def process_items(items):
    results = []
    for item in items:
        price = item.price
        # simple processing step that might be extracted
        adjusted = compute_discount(price)
        results.append(adjusted)
    return results


if __name__ == "__main__":
    # Small runtime example (won't run in tests without item objects, but keeps file valid)
    class _Item:
        def __init__(self, price):
            self.price = price

    items = [_Item(10.0), _Item(20.0), _Item(30.0)]
    calc = PriceCalculator()
    print(calc.summarize(items))
